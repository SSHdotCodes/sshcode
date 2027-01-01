// @vitest-environment jsdom
import { useSortable } from "@dnd-kit/sortable";
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, type Atom } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../hooks/useSettings";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { onChatIntent } from "./chat/chatIntent";
import { ThreadSidebarPane } from "./sidebar/ThreadSidebarPane";
import { settleAndAdvance } from "../settleAndAdvance";
import { makeThreadFixture, type ThreadFixtureOverrides } from "../test-fixtures";

vi.mock("@dnd-kit/sortable", async (load) => {
  const sortable = await load<typeof import("@dnd-kit/sortable")>();
  return { ...sortable, useSortable: vi.fn(sortable.useSortable) };
});

const world = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    threads: [] as readonly unknown[],
    params: {} as Record<string, string>,
    pathname: "/",
    locationKey: undefined as string | undefined,
    pendingKey: undefined as string | undefined,
    menu: vi.fn(async (_items: readonly unknown[]): Promise<string | null> => null),
    confirm: vi.fn(async () => true),
    command: vi.fn(async (_input: unknown): Promise<unknown> => ({ _tag: "Success" })),
    settle: vi.fn(
      async (
        _ref: unknown,
      ): Promise<{ _tag: "Success"; value: undefined } | AsyncResult.Failure<never, Error>> => ({
        _tag: "Success",
        value: undefined,
      }),
    ),
    remove: vi.fn(async (_ref: unknown) => ({ _tag: "Success" as const, value: undefined })),
  };
  return {
    state,
    listeners,
    set(patch: Partial<typeof state>) {
      Object.assign(state, patch);
      for (const listener of listeners) listener();
    },
  };
});

const MAC = EnvironmentId.make("mac");
const TOWER = EnvironmentId.make("tower");

vi.mock("@tanstack/react-router", async (original) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    world.listeners.add(listener);
    return () => world.listeners.delete(listener);
  };
  const router = {
    navigate: async ({ to, params }: { to: string; params?: Record<string, string> }) => {
      const pathname = Object.entries(params ?? {}).reduce(
        (path, [name, value]) => path.replace(`$${name}`, value),
        to,
      );
      world.set({ pathname, params: params ?? {} });
    },
    buildLocation: () => ({ pathname: "" }),
    state: { location: { pathname: "" }, matches: [] },
  };
  return {
    ...(await original<object>()),
    Link: () => null,
    useRouter: () => router,
    useNavigate: () => router.navigate,
    useLocation: ({
      select,
    }: {
      select: (location: { pathname: string; state: { __TSR_key: string } }) => unknown;
    }) => {
      const pathname = useSyncExternalStore(subscribe, () => world.state.pathname);
      const key = useSyncExternalStore(
        subscribe,
        () => world.state.pendingKey ?? world.state.locationKey ?? world.state.pathname,
      );
      return select({ pathname, state: { __TSR_key: key } });
    },
    useRouterState: ({
      select,
    }: {
      select: (state: { resolvedLocation: { state: { __TSR_key: string } } }) => unknown;
    }) => {
      const key = useSyncExternalStore(
        subscribe,
        () => world.state.locationKey ?? world.state.pathname,
      );
      return select({ resolvedLocation: { state: { __TSR_key: key } } });
    },
    useParams: ({ select }: { select: (params: Record<string, string>) => unknown }) => {
      const params = useSyncExternalStore(subscribe, () => world.state.params);
      return select(params);
    },
  };
});
vi.mock("../state/entities", async (original) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await original<object>()),
    useProjects: () => PROJECTS,
    useTopLevelThreadShells: () => world.state.threads,
    useAttentionThreadShells: () =>
      useSyncExternalStore(
        (listener) => {
          world.listeners.add(listener);
          return () => world.listeners.delete(listener);
        },
        () => world.state.threads,
      ),
    useAllEnvironmentShellsBootstrapped: () => true,
    readThreadShell: (ref: { environmentId: string; threadId: string }) =>
      (world.state.threads as ReadonlyArray<{ environmentId: string; id: string }>).find(
        (thread) => thread.environmentId === ref.environmentId && thread.id === ref.threadId,
      ) ?? null,
  };
});
const PROJECTS = vi.hoisted(() => [] as unknown[]);
const CONFIGS = vi.hoisted(() => new Map<string, unknown>());
const PRESENTATIONS = vi.hoisted(() => new Map<string, { connection: { phase: string } }>());
vi.mock("../state/environments", async (original) => {
  const environments = ["mac", "tower"].map((environmentId) => ({
    environmentId,
    label: environmentId === "mac" ? "MacBook" : "Tower",
    connection: { phase: "connected" },
  }));
  for (const environment of environments) PRESENTATIONS.set(environment.environmentId, environment);
  const connected = environments.map(({ environmentId }) => environmentId);
  const machines = new Map(connected.map((id) => [id, "laptop"]));
  return {
    ...(await original<object>()),
    useEnvironments: () => ({ environments, presentationById: PRESENTATIONS }),
    useEnvironmentIdentities: () => environments,
    useConnectedEnvironmentIds: () => connected,
    useEnvironmentMachines: () => machines,
    usePrimaryEnvironmentId: () => "mac",
    usePrimaryEnvironmentPending: () => false,
  };
});
vi.mock("../state/server", async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_RESOLVED_KEYBINDINGS } = await import("@t3tools/shared/keybindings");
  const capabilities = {
    threadSettlement: true,
    threadSnooze: true,
    threadPinning: true,
    threadNotificationMute: true,
    threadPullRequests: true,
    threadPinReorder: true,
    threadActiveReorder: true,
    chatTabs: true,
  };
  for (const id of ["mac", "tower"])
    CONFIGS.set(id, { environment: { capabilities }, providers: [], settings: {} });
  return {
    ...(await original<object>()),
    environmentServerConfigsAtom: Atom.make(CONFIGS),
    chatListTabsEnabledAtom: Atom.make<boolean | null>(true),
    // Cmd+1 to 9 as in the desktop app, whose condition a test page cannot meet.
    primaryServerKeybindingsAtom: Atom.make(
      DEFAULT_RESOLVED_KEYBINDINGS.flatMap(({ command, shortcut }) =>
        command.startsWith("thread.jump.") ||
        command === "thread.next" ||
        command === "thread.previous" ||
        command === "thread.nextUnread" ||
        command === "thread.previousUnread"
          ? [{ command, shortcut }]
          : [],
      ),
    ),
  };
});
vi.mock("../state/session", async (original) => ({
  ...(await original<object>()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../state/queries", async (original) => ({
  ...(await original<object>()),
  useThreadSearch: () => SEARCH.found,
}));
const NO_SEARCH = vi.hoisted(() => ({
  matches: [] as unknown[],
  isLoading: false,
  failed: false,
  query: "",
}));
const SEARCH = vi.hoisted(() => ({ found: NO_SEARCH }));
vi.mock("../state/query", async (original) => ({
  ...(await original<object>()),
  useEnvironmentQuery: () => ({ data: null, error: null, isPending: false, refresh: () => {} }),
}));
const DRAWN = vi.hoisted(() => [] as string[]);
vi.mock("../state/terminalSessions", async (original) => ({
  ...(await original<object>()),
  // Every row asks this once each time it is drawn.
  useThreadRunningTerminalIds: ({ threadId }: { threadId: string }) => {
    DRAWN.push(threadId);
    return NO_TERMINALS;
  },
}));
const NO_TERMINALS = vi.hoisted(() => [] as string[]);
vi.mock("../state/use-atom-command", () => {
  const run = (input: unknown) => world.state.command(input);
  return { useAtomCommand: () => run };
});
vi.mock("../hooks/useThreadActions", async (original) => ({
  ...(await original<object>()),
  useAcknowledgeThreadWoke: () => NOTHING,
  useThreadActions: () => ACTIONS,
}));
const NOTHING = vi.hoisted(() => () => {});
const ACTIONS = vi.hoisted(
  () =>
    new Proxy({} as Record<string, unknown>, {
      get: (target, name: string) =>
        name === "settleThread"
          ? world.state.settle
          : name === "deleteThread"
            ? world.state.remove
            : (target[name] ??= async () => ({ _tag: "Success", value: undefined })),
    }),
);
vi.mock("../hooks/useHandleNewThread", async (original) => ({
  ...(await original<object>()),
  useHandleNewThread: () => ({ handleNewThread: async () => {} }),
}));
vi.mock("../hooks/useScratchProject", async (original) => ({
  ...(await original<object>()),
  useScratchProject: () => ({
    scratchEnvironmentId: () => null,
    canStartChatOn: () => true,
    newChatScratchEnvironmentId: () => null,
    preferredNewChatEnvironmentId: null,
    startScratchThread: () => {},
  }),
}));
vi.mock("../localApi", () => {
  const api = {
    contextMenu: { show: (items: readonly unknown[]) => world.state.menu(items) },
    dialogs: { confirm: () => world.state.confirm() },
    persistence: { getClientSettings: async () => null, setClientSettings: async () => {} },
  };
  return { readLocalApi: () => api, ensureLocalApi: () => api };
});
const WORKFLOW_CHATS = vi.hoisted(() => new Set(["mac:step"]));
vi.mock("./workflows/WorkflowRunChatsTracker", async (original) => ({
  ...(await original<object>()),
  useHiddenWorkflowChatKeys: () => WORKFLOW_CHATS,
}));
const DROPPED = vi.hoisted(() => vi.fn());
vi.mock("./chat/threadContextDrag", async (original) => ({
  ...(await original<object>()),
  dropThreadContext: (_point: unknown, refs: ReadonlyArray<{ threadId: string }>) =>
    DROPPED(refs.map(({ threadId }) => threadId)),
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeFooter: ({ bar }: { bar?: ReactNode }) => bar ?? null,
  SidebarChromeHeader: () => null,
  SidebarUtilityMenu: () => null,
}));
vi.mock("./sidebar/SidebarQuickLinks", () => ({ SidebarQuickLinks: () => null }));
vi.mock("./sidebar/SidebarBotsGroup", () => ({ SidebarBotsGroup: () => null }));
vi.mock("./sidebar/SidebarDayStrip", () => ({ SidebarDayStrip: () => null }));
vi.mock("./sidebar/SidebarStatusDock", () => ({
  SidebarStatusDock: (props: {
    needsYouCount: number;
    needsYouElsewhere: number;
    onToggleNeedsYou: () => void;
  }) => (
    <button
      type="button"
      data-bell
      onClick={props.onToggleNeedsYou}
    >{`${props.needsYouCount} here, ${props.needsYouElsewhere} elsewhere`}</button>
  ),
}));
vi.mock("./sidebar/TerminalSessionList", () => ({
  TerminalSessionList: () => <p>Remote sessions list</p>,
}));

const { default: Sidebar } = await import("./Sidebar");
const { THREAD_JUMP_HINT_SHOW_DELAY_MS } = await import("./Sidebar.logic");
const { SidebarProvider } = await import("./ui/sidebar");
const { appAtomRegistry } = await import("../rpc/atomRegistry");
const { chatListTabsEnabledAtom, environmentServerConfigsAtom } = await import("../state/server");
const { DraftId, useComposerDraftStore } = await import("../composerDraftStore");
const { setUiModePreference } = await import("../hooks/useTheme");

let container: HTMLDivElement;
let root: Root;

const chat = (id: string, overrides: ThreadFixtureOverrides = {}) =>
  makeThreadFixture({
    environmentId: MAC,
    projectId: ProjectId.make("project"),
    title: `Chat ${id}`,
    ...overrides,
    id: ThreadId.make(id),
  });

const mount = () =>
  act(async () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SidebarProvider>
          <Sidebar />
        </SidebarProvider>
      </RegistryContext.Provider>,
    ),
  );
const rows = () =>
  [...container.querySelectorAll("[data-thread-item]")].map((row) =>
    row.getAttribute("data-thread-item"),
  );
const button = (name: string) =>
  [...container.querySelectorAll("button")].find((candidate) =>
    (candidate.getAttribute("aria-label") ?? candidate.textContent)?.startsWith(name),
  );
const search = (query: string) => type(container.querySelector("input")!, query);
const type = async (input: HTMLInputElement, query: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

beforeEach(() => {
  useThreadSelectionStore.getState().clearSelection();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  SEARCH.found = NO_SEARCH;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.getAnimations = () => [];
  document.elementFromPoint = () => null;
  localStorage.clear();
  world.set({
    threads: [],
    params: {},
    pathname: "/",
    locationKey: undefined,
    pendingKey: undefined,
    menu: vi.fn(async () => null),
    confirm: vi.fn(async () => true),
    command: vi.fn(async () => ({ _tag: "Success" })),
    settle: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
    remove: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  setUiModePreference("default");
  container.remove();
  vi.unstubAllGlobals();
});

const rowOf = (key: string) =>
  container.querySelector<HTMLElement>(`[data-thread-item="${key}"] [data-sidebar-thread-row]`)!;
const rightClick = (key: string) =>
  act(async () => {
    rowOf(key).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
const click = (target: Element, init: MouseEventInit = {}) =>
  act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
  });
const press = (key: string) =>
  act(async () => {
    container
      .querySelector("input")!
      .dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
const pointer = (target: Element, type: string, clientX: number) =>
  act(async () => {
    target.dispatchEvent(
      Object.assign(
        new MouseEvent(type, { bubbles: true, cancelable: true, clientX, buttons: 1 }),
        {
          pointerId: 1,
          isPrimary: true,
          pointerType: "mouse",
        },
      ),
    );
  });
const hover = (type: string) =>
  act(async () => {
    container.querySelector('[data-slot="sidebar-content"]')!.dispatchEvent(
      Object.assign(new MouseEvent(type, { bubbles: true, relatedTarget: document.body }), {
        pointerType: "mouse",
      }),
    );
  });
const chatTab = (name: string) =>
  [...container.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === name)!;
const MOD = navigator.platform.startsWith("Mac") ? { metaKey: true } : { ctrlKey: true };
const inTab = (thread: ReturnType<typeof chat>, name: string) => ({
  ...thread,
  source: { ...thread.source, chatTab: { name, position: 0, manual: true } },
});
const open = (environmentId: string, threadId: string) =>
  update({ pathname: `/${environmentId}/${threadId}`, params: { environmentId, threadId } });
const update = (patch: Parameters<typeof world.set>[0]) => act(async () => world.set(patch));
const settled = { settledOverride: "settled", settledAt: "2026-01-02T00:00:00.000Z" } as const;
const asking = (id: string, minute: number) =>
  chat(id, { hasPendingUserInput: true, latestUserMessageAt: `2026-01-02T00:${minute}:00.000Z` });
const highlighted = () =>
  container
    .querySelector('[role="option"][aria-selected="true"]')
    ?.closest("[data-thread-item]")
    ?.getAttribute("data-thread-item");

it("advances row times without sorting again once the last reply has settled", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-01-02T00:10:20.000Z") });
  const other = chat("other", {
    latestUserMessageAt: "2026-01-02T00:10:18.000Z",
  });
  const done = chat("done", {
    latestUserMessageAt: "2026-01-02T00:05:00.000Z",
    lastVisitedAt: "2026-01-02T00:10:16.000Z",
    latestRun: {
      runId: RunId.make("run"),
      status: "completed",
      requestedAt: null,
      startedAt: null,
      completedAt: "2026-01-02T00:10:15.000Z",
      assistantMessageId: null,
    },
  });
  world.set({ threads: [other, done] });
  await mount();
  expect(rows()).toEqual(["mac:done", "mac:other"]);
  await act(async () => vi.advanceTimersByTimeAsync(160_000));
  expect(rows()).toEqual(["mac:other", "mac:done"]);
  const time = () => rowOf("mac:done").querySelector("[data-row-time]")?.textContent;
  const before = time();
  vi.mocked(useSortable).mockClear();
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(time()).not.toBe(before);
  expect(useSortable).not.toHaveBeenCalled();
});

it("keeps the sorted list when moving between chats that need no answer", async () => {
  const sort = vi.spyOn(await import("./Sidebar.logic"), "sortSidebarSessions");
  try {
    world.set({ threads: [chat("one"), chat("two")] });
    await mount();
    await open("mac", "one");
    expect(sort).toHaveBeenCalled();
    sort.mockClear();
    await open("mac", "two");
    expect(sort).not.toHaveBeenCalled();
    await update({ threads: [asking("one", 20), chat("two")] });
    expect(rows()).toEqual(["mac:one", "mac:two"]);
    expect(sort).toHaveBeenCalled();
  } finally {
    sort.mockRestore();
  }
});

it("moves the current chat marker without recomputing drag positions for unrelated chats", async () => {
  vi.mocked(useSortable).mockClear();
  world.set({ threads: [chat("one"), chat("two"), chat("other")] });
  await mount();
  await open("mac", "one");
  const active = (id: string) => rowOf(id).matches("[data-selected=true], [aria-current]");
  expect(active("mac:one")).toBe(true);
  const positions = vi.mocked(useSortable);
  expect(positions.mock.calls.some(([item]) => item.id === "mac:other")).toBe(true);
  positions.mockClear();
  await open("mac", "two");
  expect(active("mac:two")).toBe(true);
  expect(active("mac:one")).toBe(false);
  expect(positions.mock.calls.some(([item]) => item.id === "mac:other")).toBe(false);
});

it("shows the first saved chats without clipping them, then animates new arrivals", async () => {
  const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(52);
  const animated: Element[] = [];
  const previous = HTMLElement.prototype.animate;
  HTMLElement.prototype.animate = function () {
    if (this.hasAttribute("data-thread-item")) animated.push(this);
    const animation = new EventTarget() as Animation;
    animation.cancel = vi.fn();
    return animation;
  };
  try {
    await mount();
    const saved = [chat("one"), chat("two")];
    await update({ threads: saved });
    expect(rows()).toHaveLength(2);
    expect(animated).toHaveLength(0);
    await update({ threads: [...saved, chat("new")] });
    expect(animated).toContain(rowOf("mac:new").closest("li"));
  } finally {
    height.mockRestore();
    HTMLElement.prototype.animate = previous;
  }
});

it("reports only the selected computer's search outage, using its current display name", async () => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const remote = PRESENTATIONS.get(TOWER)!;
  remote.connection.phase = "offline";
  const key = "t3code:sidebar:machine-filter:v1";
  try {
    world.set({ threads: [chat("one"), chat("two", { environmentId: TOWER })] });
    localStorage.setItem(key, JSON.stringify(MAC));
    await mount();
    await search("orchard");
    expect(container.textContent).toContain("No matching chats");
    expect(container.textContent).not.toContain("isn't connected");
    await act(async () => {
      localStorage.setItem(key, JSON.stringify(TOWER));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    });
    expect(container.textContent).toContain("Couldn't search messages. Tower isn't connected.");
    await act(async () => {
      await persistClientSettingsPatch({ screenRecordingPrivacy: true });
    });
    expect(container.textContent).toContain("Couldn't search messages. Computer ");
    expect(container.textContent).not.toContain("Tower isn't connected.");
  } finally {
    remote.connection.phase = "connected";
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  }
});

it("finds a local folder's chats by the project name shown in the sidebar", async () => {
  const local = chat("one");
  const remote = chat("other", { environmentId: TOWER });
  PROJECTS.push({
    id: local.projectId,
    environmentId: local.environmentId,
    title: "Greenhouse",
    workspaceRoot: "/projects/seedlings",
    repositoryIdentity: null,
    scripts: [],
    defaultModelSelection: null,
    createdAt: local.createdAt,
    updatedAt: local.updatedAt,
  });
  try {
    world.set({ threads: [local, remote] });
    await mount();
    await search("Greenhouse");
    expect(rows()).toEqual(["mac:one"]);
    await act(async () => {
      await persistClientSettingsPatch({ screenRecordingPrivacy: true });
    });
    const alias = privacyLabel(true, "Project", local.projectId, "");
    await search(alias);
    expect(rows()).toEqual(["mac:one"]);
    expect(rowOf("mac:one").getAttribute("aria-label")).toContain(alias);
    expect(rowOf("mac:one").getAttribute("aria-label")).not.toContain("Greenhouse");
    await search("Greenhouse");
    expect(rows()).toEqual(["mac:one"]);
  } finally {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    PROJECTS.pop();
  }
});

it("finds a chat by the name on screen and by its original title while recording", async () => {
  const local = chat("one", { title: "Notebook review" });
  world.set({ threads: [local, chat("two")] });
  await mount();
  try {
    await act(async () => {
      await persistClientSettingsPatch({ screenRecordingPrivacy: true });
    });
    const chatName = privacyLabel(true, "Chat", local.id, local.title);
    await search(chatName);
    expect(rows()).toEqual(["mac:one"]);
    await search(local.title);
    expect(rows()).toEqual(["mac:one"]);
    expect(rowOf("mac:one").textContent).toContain(chatName);
    expect(rowOf("mac:one").textContent).not.toContain(local.title);
  } finally {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  }
});

it("opens the chat menu on a found chat the list keeps folded away", async () => {
  world.set({ threads: [chat("one"), chat("old", settled)] });
  await mount();
  expect(rows()).toEqual(["mac:one"]);
  await rightClick("mac:one");
  expect(world.state.menu).toHaveBeenCalledTimes(1);
  await search("Chat old");
  await rightClick("mac:old");
  expect(world.state.menu).toHaveBeenCalledTimes(2);
});

it("keeps Mark unread available for a request but explains the restriction on the settled shelf", async () => {
  world.set({
    threads: [chat("done", settled), chat("live", { ...settled, hasPendingApprovals: true })],
  });
  await mount();
  await search("Chat");
  await rightClick("mac:done");
  expect(world.state.menu.mock.calls[0]![0]).toContainEqual(
    expect.objectContaining({
      id: "mark-unread",
      disabled: true,
      sublabel: expect.stringMatching(/un-settle/i),
    }),
  );
  await rightClick("mac:live");
  expect(world.state.menu.mock.calls[1]![0]).toContainEqual(
    expect.objectContaining({ id: "unsettle" }),
  );
  expect(world.state.menu.mock.calls[1]![0]).toContainEqual(
    expect.objectContaining({ id: "mark-unread" }),
  );
  expect(world.state.menu.mock.calls[1]![0]).not.toContainEqual(
    expect.objectContaining({ id: "mark-unread", disabled: true }),
  );
});

it("keeps Mark unread disabled when a quiet settled chat is snoozed", async () => {
  world.set({
    threads: [chat("asleep", { ...settled, snoozedUntil: "2999-01-02T00:00:00.000Z" })],
  });
  await mount();
  await search("Chat asleep");
  await rightClick("mac:asleep");
  expect(world.state.menu.mock.lastCall![0]).toContainEqual(
    expect.objectContaining({
      id: "mark-unread",
      disabled: true,
      sublabel: expect.stringMatching(/un-settle/i),
    }),
  );
});

it("offers to un-settle a settled chat that still works, not to settle it again", async () => {
  world.set({ threads: [chat("live", { ...settled, hasPendingApprovals: true })] });
  await mount();
  const row = document.querySelector('[data-thread-key="mac:live"]') ?? document.body;
  expect(row.querySelector('[aria-label="Settle chat"]')).toBeNull();
  expect(row.querySelector('[aria-label="Un-settle chat"]')).not.toBeNull();
});

it("offers an archived result neither settling nor archiving", async () => {
  world.set({ threads: [chat("gone", { archivedAt: "2026-01-02T00:00:00.000Z" })] });
  await mount();
  await search("Chat gone");
  await rightClick("mac:gone");
  expect(world.state.menu).toHaveBeenCalledOnce();
  const ids = world.state.menu.mock.calls[0]![0].map((item) => (item as { id: string }).id);
  expect(ids).toContain("delete");
  expect(ids).not.toContain("archive");
  expect(ids).not.toContain("settle");
  expect(ids).not.toContain("pin");
  expect(ids).not.toContain("snooze");
});

it("settles a found chat when the press on its button slips a little", async () => {
  // Past the first page of the list, so only the search draws it.
  const chats = Array.from({ length: 40 }, (_, index) =>
    chat(`n${index}`, { latestUserMessageAt: `2026-01-02T00:${59 - index}:00.000Z` }),
  );
  world.set({ threads: chats });
  await mount();
  expect(rows()).not.toContain("mac:n39");
  await search("Chat n39");
  const settle = rowOf("mac:n39").querySelector('[aria-label="Settle chat"]')!;
  await pointer(settle, "pointerdown", 100);
  await pointer(settle, "pointermove", 110);
  await pointer(settle, "pointerup", 110);
  await click(settle);
  expect(world.state.settle).toHaveBeenCalledOnce();
});

it("keeps the arrow keys' choice while found chats scroll under a resting pointer", async () => {
  // Chats the list has not loaded, which only the computers' own search finds.
  SEARCH.found = {
    ...NO_SEARCH,
    query: "budget",
    matches: ["one", "two", "three"].map((id) => ({
      environmentId: MAC,
      threadId: ThreadId.make(id),
      projectId: ProjectId.make("project"),
      source: "user",
      snippet: "the budget",
      messageCreatedAt: "2026-01-02T00:00:00.000Z",
      title: `Budget ${id}`,
    })),
  };
  await mount();
  await search("budget");
  const options = () => [...container.querySelectorAll('[role="option"]')];
  const chosen = () =>
    options().findIndex((option) => option.getAttribute("aria-selected") === "true");
  const mouse = (type: string) =>
    act(async () => {
      options()[0]!.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    });
  expect(options()).toHaveLength(3);
  await press("ArrowDown");
  await press("ArrowDown");
  expect(chosen()).toBe(2);
  // The browser reports a row that scrolled under the pointer as entered, not as moved over.
  await mouse("mouseover");
  expect(chosen()).toBe(2);
  await mouse("mousemove");
  expect(chosen()).toBe(0);
});

it.each([
  ["computer", "t3code:sidebar:machine-filter:v1", "mac", "all"],
  ["tab", "t3code:sidebar-chat-tab:v1", "work", ""],
])(
  "ranks a better hit first when another window changes the %s filter during search",
  async (_, key, first, all) => {
    localStorage.setItem(key, JSON.stringify(first));
    world.set({
      threads: [
        inTab(chat("one", { title: "Garden plans for spring" }), "Work"),
        chat("two", { environmentId: TOWER, title: "Garden plans" }),
      ],
    });
    await mount();
    await search("garden plans");
    expect(rows()).toEqual(["mac:one"]);
    await act(async () => {
      container
        .querySelector('[role="option"]')!
        .dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    });
    // Another window changes the filter under a resting pointer.
    const scrolledResultIds: string[] = [];
    const scrollIntoView = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(function (this: HTMLElement) {
        if (this.id.startsWith("sidebar-thread-search-result-")) scrolledResultIds.push(this.id);
      });
    try {
      await act(async () => {
        localStorage.setItem(key, JSON.stringify(all));
        window.dispatchEvent(new StorageEvent("storage", { key }));
      });
      expect(rows()).toEqual(["tower:two", "mac:one"]);
      // Only keyboard navigation or a new search scrolls; a filter change from another window must not.
      expect(scrolledResultIds).toEqual([]);
    } finally {
      scrollIntoView.mockRestore();
    }
  },
);

it("keeps the way back when the picked computer has no chat to show", async () => {
  world.set({ threads: [chat("one"), chat("two", { environmentId: TOWER })] });
  localStorage.setItem("t3code:sidebar:machine-filter:v1", JSON.stringify("mac"));
  await mount();
  expect(rows()).toEqual(["mac:one"]);
  const filter = () => container.querySelector('[role="group"] [aria-haspopup]');
  expect(filter()).not.toBeNull();
  await update({ threads: [chat("two", { environmentId: TOWER })] });
  expect(rows()).toEqual([]);
  expect(filter()).not.toBeNull();
});

it("does not say that there are no chats yet when a filter leaves them out", async () => {
  await mount();
  expect(container.textContent).toContain("No chats yet");
  const elsewhere = inTab(chat("two", { environmentId: TOWER }), "Work");
  localStorage.setItem("t3code:sidebar:machine-filter:v1", JSON.stringify("mac"));
  await act(async () => root.unmount());
  root = createRoot(container);
  await update({ threads: [elsewhere] });
  await mount();
  expect(rows()).toEqual([]);
  expect(container.textContent).not.toContain("No chats yet");
  expect(container.textContent).toContain("No chats on this computer");
  await click(chatTab("Work"));
  expect(container.textContent).toContain("No chats in this tab on this computer");
});

it("shows remote sessions again on the next visit after a chat filter closed them", async () => {
  world.set({ threads: [chat("one")], pathname: "/terminal" });
  await mount();
  expect(container.textContent).toContain("Remote sessions list");
  await click(button("All")!);
  expect(rows()).toEqual(["mac:one"]);
  await update({ pathname: "/mac/one", params: { environmentId: "mac", threadId: "one" } });
  await update({ pathname: "/terminal", params: {} });
  expect(container.textContent).toContain("Remote sessions list");
});

it("moves the highlight to the next chat when the highlighted one leaves a filter", async () => {
  const chats = [asking("a", 40), asking("b", 30), asking("c", 20)];
  world.set({ threads: chats });
  await mount();
  await click(button("Needs you")!);
  await press("ArrowDown");
  expect(highlighted()).toBe("mac:b");
  await update({ threads: [chats[0], chats[2]] });
  expect(highlighted()).toBe("mac:c");
});

it("does not scroll a filter to its top when another chat joins it", async () => {
  const chats = [asking("a", 40), asking("b", 30)];
  world.set({ threads: chats });
  await mount();
  await click(button("Needs you")!);
  const scroll = vi.mocked(HTMLElement.prototype.scrollIntoView);
  scroll.mockClear();
  await update({ threads: [asking("new", 50), ...chats] });
  expect(highlighted()).toBe("mac:new");
  expect(scroll).not.toHaveBeenCalled();
  await press("ArrowDown");
  expect(scroll).toHaveBeenCalled();
});

it("keeps the open chat in the list when it is on a computer the list leaves out", async () => {
  world.set({ threads: [chat("one"), chat("two", { environmentId: TOWER })] });
  localStorage.setItem("t3code:sidebar:machine-filter:v1", JSON.stringify("mac"));
  await mount();
  expect(rows()).toEqual(["mac:one"]);
  await update({ pathname: "/tower/two", params: { environmentId: "tower", threadId: "two" } });
  expect(rows()).toContain("tower:two");
});

it("deletes every chat it asked about, also one that left the list meanwhile", async () => {
  world.set({ threads: [chat("one"), chat("two"), chat("three")] });
  await mount();
  await click(rowOf("mac:one"), MOD);
  await click(rowOf("mac:two"), MOD);
  world.set({
    menu: vi.fn(async () => "delete"),
    confirm: vi.fn(async () => {
      world.set({ threads: [chat("one"), chat("two", settled), chat("three")] });
      await new Promise((resolve) => setTimeout(resolve, 20));
      return true;
    }),
  });
  await rightClick("mac:one");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
  expect(world.state.confirm).toHaveBeenCalledOnce();
  expect(
    world.state.remove.mock.calls.map(([ref]) => (ref as { threadId: string }).threadId),
  ).toEqual(["one", "two"]);
});

it("copies selected chat IDs with names from both computers and respects hidden names at copy time", async () => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    const first = chat("first", { title: "Index\nnotes" });
    const second = chat("second", { environmentId: TOWER, title: "Index notes" });
    const menu = vi.fn(async (_items: readonly unknown[]) => "copy-chat-ids");
    world.set({ threads: [first, second, chat("unselected")], menu });
    await mount();
    await click(rowOf(`${MAC}:first`), MOD);
    await click(rowOf(`${TOWER}:second`), MOD);
    await rightClick(`${MAC}:first`);
    expect(menu.mock.calls[0]![0]).toContainEqual(
      expect.objectContaining({ label: "Copy chat names and IDs (2)" }),
    );
    const lines = writeText.mock.calls[0]![0].split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^Index notes .+ first$/);
    expect(lines[1]).toMatch(/^Index notes .+ second$/);
    expect(lines[0]!.replace("first", "second")).not.toBe(lines[1]);
    expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(2);

    let pick = (_action: string) => {};
    menu.mockImplementationOnce(() => new Promise<string>((done) => (pick = done)));
    await rightClick(`${MAC}:first`);
    await act(async () => {
      await persistClientSettingsPatch({ screenRecordingPrivacy: true });
    });
    await act(async () => pick("copy-chat-ids"));
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText.mock.calls[1]![0]).not.toContain("Index notes");
    expect(writeText.mock.calls[1]![0]).toMatch(/Computer .* first\nChat .*Computer .* second$/);
    expect(world.state.remove).not.toHaveBeenCalled();
  } finally {
    Reflect.deleteProperty(navigator, "clipboard");
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  }
});

it.each([
  ["settled", settled],
  ["snoozed", { snoozedUntil: "2999-01-02T00:00:00.000Z" }],
] as const)(
  "brings the first %s chat into view only when the shelf is opened",
  async (shelf, fields) => {
    const threads = [chat("current"), chat("old", fields)];
    world.set({ threads });
    await mount();
    const toggle = container.querySelector(`[data-testid="sidebar-${shelf}-shelf-toggle"]`)!;
    const scroll = vi.mocked(HTMLElement.prototype.scrollIntoView);
    scroll.mockClear();
    await click(toggle);
    expect(rows()).toContain("mac:old");
    expect(scroll.mock.contexts).toEqual([rowOf("mac:old")]);
    scroll.mockClear();
    await update({ threads: [chat("new"), ...threads] });
    await click(toggle);
    expect(scroll).not.toHaveBeenCalled();
  },
);

it("prepares a chat on a real hover or press, not when opening a shelf moves a row under the mouse", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  world.set({ threads: [chat("one"), chat("old", settled)] });
  await mount();
  const release = vi.fn();
  const prepare = vi.fn(() => release);
  const stop = onChatIntent(prepare);
  try {
    const toggle = container.querySelector('[data-testid="sidebar-settled-shelf-toggle"]')!;
    await click(toggle);
    const row = rowOf("mac:old");
    const mouse = (type: string) =>
      act(async () => {
        row.dispatchEvent(
          Object.assign(new MouseEvent(type, { bubbles: true, relatedTarget: document.body }), {
            pointerType: "mouse",
          }),
        );
      });
    // Scrolling the first row into view sends pointerover without pointermove.
    await mouse("pointerover");
    await act(async () => vi.advanceTimersByTimeAsync(150));
    expect(prepare).not.toHaveBeenCalled();

    await mouse("pointermove");
    await mouse("pointermove");
    await act(async () => vi.advanceTimersByTimeAsync(150));
    expect(prepare).toHaveBeenCalledExactlyOnceWith("mac:old");
    await mouse("pointerout");
    expect(release).toHaveBeenCalledOnce();

    await mouse("pointerover");
    await pointer(row, "pointerdown", 100);
    expect(prepare).toHaveBeenCalledTimes(2);
    await mouse("pointerout");
    expect(release).toHaveBeenCalledTimes(2);
  } finally {
    stop();
  }
});

it("drags only the selected chats whose rows it draws", async () => {
  localStorage.setItem("t3code:sidebar:settled-expanded", "true");
  world.set({ threads: [chat("one"), chat("two"), chat("old", settled)] });
  await mount();
  await click(rowOf("mac:old"), MOD);
  await click(rowOf("mac:one"), MOD);
  await click(container.querySelector('[data-testid="sidebar-settled-shelf-toggle"]')!);
  expect(rows().toSorted()).toEqual(["mac:one", "mac:two"]);
  DROPPED.mockClear();
  const row = rowOf("mac:one");
  await pointer(row, "pointerdown", 100);
  await pointer(row, "pointermove", 400);
  await pointer(row, "pointerup", 400);
  // A browser ends the press with a click, which the drag takes.
  await click(row);
  expect(DROPPED).toHaveBeenCalledWith(["one"]);
});

it("shows a draft's chat although it was started on another computer than the list's", async () => {
  world.set({ threads: [chat("one")] });
  localStorage.setItem("t3code:sidebar:machine-filter:v1", JSON.stringify("mac"));
  await mount();
  await update({ threads: [chat("one"), chat("new", { environmentId: TOWER })] });
  await open("tower", "new");
  expect(rows()).toContain("tower:new");
});

it("leaves the computer filter alone for a chat it already shows and after a visit elsewhere", async () => {
  world.set({ threads: [chat("one"), chat("two", { environmentId: TOWER })] });
  await mount();
  await open("tower", "two");
  await act(async () => {
    localStorage.setItem("t3code:sidebar:machine-filter:v1", JSON.stringify("mac"));
    window.dispatchEvent(new StorageEvent("storage", { key: "t3code:sidebar:machine-filter:v1" }));
  });
  expect(rows()).toEqual(["mac:one"]);
  await update({ pathname: "/settings", params: {} });
  await open("tower", "two");
  expect(rows()).toEqual(["mac:one"]);
  await open("mac", "one");
  expect(rows()).toEqual(["mac:one"]);
});

it("keeps the picked tab and computer while a subagent's chat is open", async () => {
  const lead = inTab(chat("lead"), "Work");
  const child = chat("child", {
    environmentId: TOWER,
    lineage: {
      rootThreadId: ThreadId.make("lead"),
      parentThreadId: ThreadId.make("lead"),
      relationshipToParent: "subagent",
    },
  });
  world.set({ threads: [lead, chat("other"), child] });
  localStorage.setItem("t3code:sidebar-chat-tab:v1", JSON.stringify("work"));
  localStorage.setItem("t3code:sidebar:machine-filter:v1", JSON.stringify("mac"));
  await mount();
  await open("mac", "lead");
  expect(rows()).toEqual(["mac:lead"]);
  await open("tower", "child");
  expect(rows()).toEqual(["mac:lead"]);
  await open("mac", "other");
  expect(rows().toSorted()).toEqual(["mac:lead", "mac:other"]);
});

it("tells the bell of the chats a picked tab leaves out", async () => {
  world.set({
    threads: [inTab(chat("calm"), "Work"), asking("a", 40), asking("b", 30)],
  });
  const bell = () => container.querySelector("[data-bell]")!.textContent;
  localStorage.setItem("t3code:sidebar-chat-tab:v1", JSON.stringify("work"));
  await mount();
  expect(rows()).toEqual(["mac:calm"]);
  expect(bell()).toBe("0 here, 2 elsewhere");
  await click([...container.querySelectorAll<HTMLElement>('[role="tab"]')][0]!);
  expect(bell()).toBe("2 here, 0 elsewhere");
});

it("opens every chat counted by the bell even with an unrelated search still in the sidebar", async () => {
  world.set({ threads: [chat("calm"), asking("delivery", 40), asking("carton", 30)] });
  await mount();
  await search("Chat calm");
  expect(rows()).toEqual(["mac:calm"]);
  const bell = () => container.querySelector<HTMLButtonElement>("[data-bell]")!;
  expect(bell().textContent).toBe("2 here, 0 elsewhere");
  await click(bell());
  expect(rows().toSorted()).toEqual(["mac:carton", "mac:delivery"]);
  await click(bell());
  expect(rows().toSorted()).toEqual(["mac:calm", "mac:carton", "mac:delivery"]);
});

it("leaves the list where it is when the pointer crosses its results", async () => {
  world.set({ threads: [asking("a", 40), asking("b", 30)] });
  await mount();
  await click(button("Needs you")!);
  const scroll = vi.mocked(HTMLElement.prototype.scrollIntoView);
  scroll.mockClear();
  await act(async () => {
    rowOf("mac:b").dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
  });
  expect(highlighted()).toBe("mac:b");
  expect(scroll).not.toHaveBeenCalled();
});

it("updates the collapsed unread badge between minute ticks with the list unmounted", async () => {
  const { SidebarAttentionSource } = await import("./Sidebar.attentionSource");
  const { sidebarAttentionCountsAtom } = await import("./Sidebar.attention");
  vi.useFakeTimers({ now: Date.parse("2026-01-02T00:10:20.000Z") });
  const sleeping = chat("asleep", {
    snoozedUntil: "2026-01-02T00:10:30.000Z",
    lastVisitedAt: "2026-01-02T00:00:00.000Z",
    latestRun: {
      runId: RunId.make("run"),
      status: "completed",
      requestedAt: null,
      startedAt: null,
      completedAt: "2026-01-02T00:01:00.000Z",
      assistantMessageId: null,
    },
  });
  world.set({
    threads: [sleeping, { ...asking("b", 10), snoozedUntil: "2026-01-02T00:10:35.000Z" }],
  });
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SidebarAttentionSource />
      </RegistryContext.Provider>,
    ),
  );
  const counts = () => appAtomRegistry.get(sidebarAttentionCountsAtom);
  expect(counts()).toEqual({ unread: 0, needsYou: 0 });
  await act(async () => vi.advanceTimersByTimeAsync(10_100));
  expect(counts()).toEqual({ unread: 1, needsYou: 0 });
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(counts()).toEqual({ unread: 1, needsYou: 1 });
});

it("counts a chat the moment its snooze ends, as its row shows", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-01-02T00:10:20.000Z") });
  world.set({
    threads: [
      { ...asking("a", 10), snoozedUntil: "2026-01-02T00:10:30.000Z" },
      { ...asking("b", 10), environmentId: TOWER },
    ],
  });
  await mount();
  expect(rows()).toEqual(["tower:b"]);
  expect(button("Needs you")!.textContent).toBe("Needs you1");
  await act(async () => vi.advanceTimersByTimeAsync(10_100));
  expect(rows().toSorted()).toEqual(["mac:a", "tower:b"]);
  expect(button("Needs you")!.textContent).toBe("Needs you2");
});

it("puts a chat whose snooze ends under Needs you at once, also in the boxes layout", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-01-02T00:10:20.000Z") });
  localStorage.setItem("t3code:sidebar-layout:v2", JSON.stringify("boxes"));
  world.set({ threads: [{ ...asking("a", 10), snoozedUntil: "2026-01-02T00:10:30.000Z" }] });
  await mount();
  await act(async () => vi.advanceTimersByTimeAsync(10_100));
  expect(rows()).toEqual(["mac:a"]);
  const headings = [...container.querySelectorAll("li")].map((item) => item.textContent);
  expect(headings).toContain("Needs you");
  expect(headings).not.toContain("Recent");
});

it("wakes a snoozed chat although the clock was set back before its time", async () => {
  const start = Date.parse("2026-01-02T00:10:20.000Z");
  vi.useFakeTimers({ now: start });
  world.set({ threads: [{ ...chat("a"), snoozedUntil: "2026-01-02T00:10:25.000Z" }] });
  await mount();
  await act(async () => vi.advanceTimersByTimeAsync(4_000));
  vi.setSystemTime(start + 1_000);
  await act(async () => vi.advanceTimersByTimeAsync(1_100));
  expect(rows()).toEqual([]);
  await act(async () => vi.advanceTimersByTimeAsync(4_000));
  expect(rows()).toEqual(["mac:a"]);
});

it("keeps a renamed tab's chats on screen until its computer has the new name", async () => {
  const tab = (name: string) => [inTab(chat("one"), name), chat("two")];
  world.set({ threads: tab("Work") });
  localStorage.setItem("t3code:sidebar-chat-tab:v1", JSON.stringify("work"));
  await mount();
  expect(rows()).toEqual(["mac:one"]);
  const rename = async (name: string) => {
    world.set({ menu: vi.fn(async () => "chat-tab:rename") });
    const work = [...container.querySelectorAll('[role="tab"]')].at(-1)!;
    await act(async () => {
      work.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    const field = container.querySelector<HTMLInputElement>('input[aria-label="Tab name"]')!;
    await type(field, name);
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
  };
  // Refused: the tab stays the picked one, under its old name.
  let answer = (_result: unknown) => {};
  const command = vi.fn(() => new Promise<unknown>((resolve) => (answer = resolve)));
  world.set({ command });
  await rename("Office");
  expect(command).toHaveBeenCalled();
  expect(rows()).toEqual(["mac:one"]);
  await act(async () => answer({ _tag: "Failure", cause: { reasons: [] } }));
  expect(rows()).toEqual(["mac:one"]);
  expect(localStorage.getItem("t3code:sidebar-chat-tab:v1")).toBe('"work"');
  await rename("Office");
  expect(rows()).toEqual(["mac:one"]);
  await update({ threads: tab("Office") });
  await act(async () => answer({ _tag: "Success" }));
  expect(rows()).toEqual(["mac:one"]);
  expect(localStorage.getItem("t3code:sidebar-chat-tab:v1")).toBe('"office"');
});

const tabNameField = () =>
  container.querySelector<HTMLInputElement>('input[aria-label="Tab name"]');
const tabMenuLabels = () => {
  const items = vi.mocked(world.state.menu).mock.lastCall![0] as ReadonlyArray<{
    id: string;
    children?: ReadonlyArray<{ label: string }>;
  }>;
  return items.find((item) => item.id === "chat-tab:menu")?.children?.map(({ label }) => label);
};

it.each(["default", "discord"] as const)(
  "hides name editing in %s menus while recording and ignores late choices",
  async (mode) => {
    setUiModePreference(mode);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    try {
      let resolve = (_value: string) => {};
      world.set({
        threads: [inTab(chat("one"), "Payroll")],
        menu: vi.fn(() => new Promise<string>((done) => (resolve = done))),
      });
      localStorage.setItem("t3code:sidebar-chat-tab:v1", JSON.stringify("payroll"));
      await mount();
      const menu = () =>
        act(async () => {
          const tab = container.querySelector(
            mode === "discord" ? '[data-server="payroll"]' : '[data-chat-tab-key="payroll"]',
          )!;
          tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        });
      const labels = () =>
        world.state.menu.mock.lastCall![0].map((item) => (item as { label: string }).label);
      const choice = mode === "discord" ? "chat-tab:server-settings" : "chat-tab:rename";
      await menu();
      expect(labels()).toContain(mode === "discord" ? "Server settings" : "Rename tab");
      await act(async () => {
        await persistClientSettingsPatch({ screenRecordingPrivacy: true });
      });
      await act(async () => resolve(choice));
      expect(document.body.textContent).not.toContain("Payroll");
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      await menu();
      expect(labels()).not.toContain("Rename tab");
      expect(labels()).not.toContain("Rename server");
      expect(labels()).not.toContain("Server settings");
      await act(async () => resolve(choice));
      if (mode === "discord") {
        await click(container.querySelector(".dc-machine-header")!);
        expect(document.body.textContent).toContain("Manage computers");
        expect(document.body.textContent).not.toContain("Server settings");
      }
      await act(async () => {
        await persistClientSettingsPatch({ screenRecordingPrivacy: false });
      });
      expect(tabNameField()).toBeNull();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    }
  },
);

it("never shows a chat's title in the new tab's name while names are hidden", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
  try {
    world.set({
      threads: [chat("one"), inTab(chat("two"), "Payroll")],
      menu: vi.fn(async () => "chat-tab:new"),
    });
    await mount();
    await rightClick("mac:one");
    expect(tabNameField()!.value).toBe("New tab");
    expect(tabMenuLabels()).toEqual([expect.stringMatching(/^Tab /), "New tab…"]);
  } finally {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  }
});

it("takes a suggested tab name off the screen the moment names are hidden", async () => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  try {
    world.set({ threads: [chat("one")], menu: vi.fn(async () => "chat-tab:new") });
    await mount();
    await rightClick("mac:one");
    expect(tabNameField()!.value).toBe("Chat one");
    await act(async () => {
      await persistClientSettingsPatch({ screenRecordingPrivacy: true });
    });
    expect(tabNameField()).toBeNull();
    // Nothing was named yet, so nothing is saved, also not once names are shown again.
    await act(async () => {
      await persistClientSettingsPatch({ screenRecordingPrivacy: false });
    });
    expect(tabNameField()).toBeNull();
    expect(world.state.command).not.toHaveBeenCalled();
  } finally {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  }
});

it("offers no new tab while the chat list has no tabs, but still moves into the ones there are", async () => {
  const preference = chatListTabsEnabledAtom as Atom.Writable<boolean | null>;
  appAtomRegistry.set(preference, false);
  try {
    world.set({ threads: [chat("one"), inTab(chat("two"), "Work")] });
    await mount();
    await rightClick("mac:one");
    expect(tabMenuLabels()).toEqual(["Work"]);
    await update({ threads: [chat("one")] });
    await rightClick("mac:one");
    expect(tabMenuLabels()).toBeUndefined();
  } finally {
    appAtomRegistry.set(preference, true);
  }
});

it("redraws only the changed chat's row, in the list and in a filter", async () => {
  const chats = [asking("a", 40), asking("b", 30), asking("c", 20)];
  world.set({ threads: chats });
  await mount();
  DRAWN.length = 0;
  await update({ threads: [{ ...chats[0]!, title: "Another title" }, chats[1], chats[2]] });
  expect([...new Set(DRAWN)]).toEqual(["a"]);
  await click(button("Needs you")!);
  expect(rows()).toHaveLength(3);
  DRAWN.length = 0;
  await update({ threads: [{ ...chats[0]!, title: "A third title" }, chats[1], chats[2]] });
  expect([...new Set(DRAWN)]).toEqual(["a"]);
});

it("draws no row again when a computer sends new limits, health or settings", async () => {
  const models = [{ slug: "sonnet", name: "Sonnet", isCustom: false, capabilities: null }];
  const configs = (checkedAt: string, displayName = "Claude") =>
    new Map(
      [...CONFIGS].map(([id, config]) => [
        id,
        {
          ...(config as object),
          settings: { providerInstances: {}, projectSettingsOverrides: {} },
          providers: [
            {
              instanceId: "claudeAgent",
              driver: "claudeAgent",
              displayName,
              enabled: true,
              installed: true,
              status: "ready",
              models,
              checkedAt,
              usageLimits: { checkedAt, windows: [] },
            },
          ],
        },
      ]),
    ) as never;
  const atom = environmentServerConfigsAtom as Atom.Writable<never>;
  world.set({ threads: [asking("a", 40), asking("b", 30)] });
  appAtomRegistry.set(atom, configs("2026-01-02T00:00:00.000Z"));
  await mount();
  try {
    DRAWN.length = 0;
    await act(async () => appAtomRegistry.set(atom, configs("2026-01-02T00:05:00.000Z")));
    expect(DRAWN).toEqual([]);
    // The rows' own part of it still arrives.
    await act(async () => appAtomRegistry.set(atom, configs("2026-01-02T00:05:00.000Z", "Mine")));
    expect([...new Set(DRAWN)].toSorted()).toEqual(["a", "b"]);
  } finally {
    await act(async () => appAtomRegistry.set(atom, CONFIGS as never));
  }
});

it("says why a chat with a plan appears in Needs you", async () => {
  world.set({ threads: [chat("review", { hasActionableProposedPlan: true })] });
  await mount();
  await click(button("Needs you")!);
  expect(rows()).toEqual(["mac:review"]);
  expect(container.querySelector("[data-thread-item]")?.textContent).toContain("Plan ready");
});

it("never hides a chat that asks or works under Show more", async () => {
  const chats = Array.from({ length: 34 }, (_, index) => asking(`c${index}`, 59 - index));
  world.set({
    threads: [...chats, ...Array.from({ length: 9 }, (_, index) => chat(`idle${index}`))],
  });
  await mount();
  expect(rows()).toHaveLength(34);
  expect(rows()).toContain("mac:c33");
  expect(button("Show 9 more")).toBeDefined();
});

it("keeps the row of the open chat past the settled chats Discord mode shows", async () => {
  setUiModePreference("discord");
  const chats = Array.from({ length: 12 }, (_, index) =>
    chat(`s${index}`, {
      settledOverride: "settled",
      settledAt: `2026-01-02T00:00:${59 - index}.000Z`,
    }),
  );
  world.set({ threads: chats });
  await mount();
  expect(rows()).toHaveLength(10);
  const missing = chats.map(({ id }) => `mac:${id}`).find((key) => !rows().includes(key))!;
  await open("mac", missing.slice(4));
  expect(rows()).toContain(missing);
  expect(button("Show more settled chats")).toBeDefined();
});

it("marks other tabs for ready plans and unseen failures, then clears a failure read elsewhere", async () => {
  const plan = inTab(chat("draft", { hasActionableProposedPlan: true }), "Docs");
  const failed = inTab(
    chat("build", {
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: "Stopped",
        updatedAt: "2026-01-02T00:11:00.000Z",
      },
      updatedAt: "2026-01-02T00:11:00.000Z",
      lastVisitedAt: "2026-01-02T00:10:00.000Z",
    }),
    "Build",
  );
  world.set({ threads: [plan, failed] });
  await mount();
  const marked = (name: string) =>
    chatTab(name).querySelector('[aria-label="A chat needs you"]') !== null;
  expect([marked("Docs"), marked("Build")]).toEqual([true, true]);
  await update({ threads: [plan, { ...failed, lastVisitedAt: failed.updatedAt }] });
  expect([marked("Docs"), marked("Build")]).toEqual([true, false]);
});

it("lets an unopened failure stop asking after a day even without a completion time", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-01-02T00:10:20.000Z") });
  const updatedAt = "2026-01-01T00:10:40.000Z";
  const failed = chat("build", {
    runtime: {
      status: "failed",
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: null,
      lastError: "Stopped",
      updatedAt,
    },
    updatedAt,
    lastVisitedAt: null,
  });
  world.set({ threads: [inTab(failed, "Build")] });
  await mount();
  const mark = () => chatTab("Build").querySelector('[aria-label="A chat needs you"]');
  expect(mark()).not.toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(40_000));
  expect(mark()).toBeNull();
});

it("keeps a sleeping chat from marking a tab as needing you", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-01-02T00:10:20.000Z") });
  world.set({
    threads: [inTab({ ...asking("a", 10), snoozedUntil: "2026-01-02T00:10:30.000Z" }, "Build")],
  });
  await mount();
  const mark = () => chatTab("Build").querySelector('[aria-label="A chat needs you"]');
  expect(mark()).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(10_100));
  expect(mark()).not.toBeNull();
});

it("keeps the rows still under the pointer in a tab picked while it was there", async () => {
  const answered = (id: string, minute: number) =>
    inTab(chat(id, { latestUserMessageAt: `2026-01-02T00:${minute}:00.000Z` }), "Build");
  const doc = inTab(chat("doc"), "Docs");
  world.set({ threads: [doc, answered("a", 40), answered("b", 30), answered("c", 20)] });
  await mount();
  await click(chatTab("Docs"));
  expect(rows()).toEqual(["mac:doc"]);
  await hover("pointerover");
  await click(chatTab("Build"));
  expect(rows()).toEqual(["mac:a", "mac:b", "mac:c"]);
  await update({ threads: [doc, answered("a", 40), answered("b", 30), answered("c", 50)] });
  expect(rows()).toEqual(["mac:a", "mac:b", "mac:c"]);
  await hover("pointerout");
  expect(rows()).toEqual(["mac:c", "mac:a", "mac:b"]);
});

it("keeps the place of a chat opened again before the pointer left the list", async () => {
  const seen = (thread: ReturnType<typeof chat>) => ({
    ...thread,
    lastVisitedAt: "2026-01-02T01:00:00.000Z",
  });
  const [a, b, c] = [unread("a", 40), unread("b", 30), unread("c", 20)] as const;
  const read = [seen(unread("newer", 50)), seen(unread("older", 10))];
  world.set({ threads: [a, b, c, ...read] });
  await mount();
  await hover("pointerover");
  await open("mac", "a");
  await update({ threads: [seen(a), b, c, ...read] });
  await open("mac", "b");
  await update({ threads: [seen(a), seen(b), c, ...read] });
  await open("mac", "a");
  await hover("pointerout");
  expect(rows()).toEqual(["mac:a", "mac:c", "mac:newer", "mac:b", "mac:older"]);

  // Left with the pointer elsewhere, it has gone to its place and stays there.
  await open("mac", "c");
  await update({ threads: [seen(a), seen(b), seen(c), ...read] });
  expect(rows()).toEqual(["mac:c", "mac:newer", "mac:a", "mac:b", "mac:older"]);
  await hover("pointerover");
  await open("mac", "a");
  await hover("pointerout");
  expect(rows()).toEqual(["mac:newer", "mac:a", "mac:b", "mac:c", "mac:older"]);
});

it("lets go of the order when the pointer is elsewhere and nothing said that it left", async () => {
  const answered = (id: string, minute: number) =>
    chat(id, { latestUserMessageAt: `2026-01-02T00:${minute}:00.000Z` });
  const outside = document.body.appendChild(document.createElement("button"));
  world.set({ threads: [answered("a", 40), answered("b", 30), answered("c", 20)] });
  await mount();
  await hover("pointerover");
  // The row under the pointer goes away, so no pointerout comes.
  await update({ threads: [answered("b", 30), answered("c", 50)] });
  expect(rows()).toEqual(["mac:b", "mac:c"]);
  await act(async () => {
    outside.dispatchEvent(
      Object.assign(new MouseEvent("pointerover", { bubbles: true }), { pointerType: "mouse" }),
    );
  });
  expect(rows()).toEqual(["mac:c", "mac:b"]);
  outside.remove();
});

it("jumps from Settings in the chat list’s current order and leaves capture alone", async () => {
  const chats = ["a", "b", "c"].map((id, index) =>
    chat(id, { pinnedAt: "2026-01-01T12:00:00.000Z", pinOrderKey: "a" + index }),
  );
  world.set({ threads: chats, pathname: "/settings/keybindings" });
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SidebarProvider>
          <ThreadSidebarPane settings>
            <Sidebar />
          </ThreadSidebarPane>
        </SidebarProvider>
      </RegistryContext.Provider>,
    ),
  );
  expect(rows()).toEqual([]);
  const field = container.appendChild(document.createElement("input"));
  field.setAttribute("data-keybinding-capture", "");
  const go = () =>
    act(async () => {
      field.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "2",
          code: "Digit2",
          ...MOD,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
  await go();
  expect(world.state.pathname).toBe("/settings/keybindings");
  field.removeAttribute("data-keybinding-capture");
  await go();
  expect(world.state.params.threadId).toBe("b");
  field.remove();
});

it("opens the chat whose number was on screen, also when another chat got news meanwhile", async () => {
  const answered = (id: string, minute: number) =>
    chat(id, { latestUserMessageAt: `2026-01-02T00:${minute}:00.000Z` });
  const key = (type: string, name: string, held: boolean) =>
    act(async () => {
      window.dispatchEvent(
        new KeyboardEvent(type, {
          key: name,
          code: /\d/.test(name) ? `Digit${name}` : name,
          ...(held ? MOD : {}),
          cancelable: true,
        }),
      );
    });
  const held = "metaKey" in MOD ? "Meta" : "Control";
  world.set({ threads: [answered("a", 40), answered("b", 30), answered("c", 20)] });
  await mount();
  await key("keydown", held, true);
  await act(
    async () => new Promise((resolve) => setTimeout(resolve, THREAD_JUMP_HINT_SHOW_DELAY_MS + 20)),
  );
  expect(container.querySelector('[data-thread-item="mac:b"]')!.textContent).toContain("2");
  await update({ threads: [answered("a", 40), answered("b", 30), answered("c", 50)] });
  await key("keydown", "2", true);
  expect(world.state.params.threadId).toBe("b");
  await key("keyup", held, false);
  expect(rows()).toEqual(["mac:c", "mac:a", "mac:b"]);
});

it("marks the row of a comparison whichever of its chats is open, and keeps the tab", async () => {
  const compared = (id: string) => {
    const thread = inTab(chat(id), "Build");
    const comparison = { id: "cmp", title: "Sorting", threadIds: ["m1", "m2"] };
    return { ...thread, source: { ...thread.source, comparison } };
  };
  world.set({
    threads: [compared("m1"), compared("m2"), inTab(chat("one"), "Build"), chat("two")],
  });
  await mount();
  await click(chatTab("Build"));
  expect(rows().toSorted()).toEqual(["mac:m1", "mac:one"]);
  await open("mac", "m2");
  expect(rows().toSorted()).toEqual(["mac:m1", "mac:one"]);
  expect(rowOf("mac:m1").matches("[data-selected=true], [aria-current]")).toBe(true);
});

it("keeps the picked tab when a workflow's own chat is opened", async () => {
  world.set({ threads: [inTab(chat("one"), "Build"), chat("two"), chat("step")] });
  await mount();
  await click(chatTab("Build"));
  expect(rows()).toEqual(["mac:one"]);
  await open("mac", "step");
  expect(rows()).toEqual(["mac:one"]);
});

it("keeps the row of the open chat in a collapsed group of Discord mode", async () => {
  setUiModePreference("discord");
  world.set({ threads: [chat("one"), chat("two"), chat("far", { environmentId: TOWER })] });
  await mount();
  await open("mac", "one");
  await click(button("MacBook")!);
  expect(rows()).toEqual(["mac:one", "tower:far"]);
  expect(button("MacBook")!.textContent).toContain("2");
  await open("tower", "far");
  expect(rows()).toEqual(["tower:far"]);
});

it.each(["click", "Enter"])(
  "keeps typing and plain paste between a row %s and its composer taking focus",
  async (action) => {
    world.set({ threads: [chat("one"), chat("next")] });
    await mount();
    await open("mac", "one");
    const row = rowOf("mac:next");
    const draft = { environmentId: MAC, threadId: ThreadId.make("next") };
    const store = useComposerDraftStore.getState();
    const key = (value: string) =>
      row.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: value,
          bubbles: true,
          cancelable: true,
        }),
      );
    await act(async () => {
      store.setPrompt(draft, "Keep ");
      row.focus();
      key("a"); // Just tabbing through the list.
    });
    if (action === "click") await click(row);
    else
      await act(async () => {
        key(action);
      });
    await act(async () => {
      key("i");
      key("t");
      key(" ");
      row.dispatchEvent(
        Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
          clipboardData: {
            files: [],
            getData: (type: string) => (type === "text/plain" ? "here" : ""),
          },
        }),
      );
      row.blur();
      row.focus();
      key("z");
    });
    expect(store.getComposerDraft(draft)?.prompt).toBe("Keep it here");
    expect(
      store.getComposerDraft({ environmentId: MAC, threadId: ThreadId.make("one") }),
    ).toBeNull();
    await act(async () => store.clearComposerContent(draft));
  },
);

it("discards one draft on a double click, not the one that moves up", async () => {
  const session = (threadId: string, hour: number) => ({
    environmentId: MAC,
    projectId: ProjectId.make("project"),
    threadId: ThreadId.make(threadId),
    createdAt: `2026-01-02T0${hour}:00:00.000Z`,
  });
  const drafts = { first: DraftId.make("first"), second: DraftId.make("second") };
  useComposerDraftStore.setState({
    draftThreadsByThreadKey: { first: session("d1", 2), second: session("d2", 1) } as never,
  });
  for (const draft of Object.values(drafts))
    useComposerDraftStore.getState().setPrompt(draft, draft);
  await mount();
  const shown = () =>
    [...container.querySelectorAll('[data-testid="sidebar-draft-row"]')].map((row) =>
      row.getAttribute("aria-label"),
    );
  expect(shown()).toHaveLength(2);
  await click(button("Discard draft")!, { detail: 1 });
  await click(button("Discard draft")!, { detail: 2 });
  expect(shown()).toEqual([expect.stringContaining("second")]);
  await click(button("Discard draft")!, { detail: 1 });
  expect(shown()).toEqual([]);
});

it("keeps the picked tab at a start where the open chat's computer answers last", async () => {
  localStorage.setItem("t3code:sidebar-chat-tab:v1", JSON.stringify("build"));
  const here = [inTab(chat("one"), "Build"), chat("two")];
  world.set({
    threads: here,
    pathname: "/tower/far",
    params: { environmentId: "tower", threadId: "far" },
  });
  await mount();
  await update({ threads: [...here, inTab(chat("far", { environmentId: TOWER }), "Build")] });
  expect(rows().toSorted()).toEqual(["mac:one", "tower:far"]);
});

it("returns focus to the open chat row when the focused row leaves the list", async () => {
  const one = chat("one");
  world.set({ threads: [one, chat("other")] });
  await mount();
  await open("mac", "one");
  rowOf("mac:other").focus();
  await update({ threads: [one, chat("other", settled)] });
  expect(rowOf("mac:other")).toBeNull();
  expect(document.activeElement).toBe(rowOf("mac:one"));
});

it("keeps chat Undo available after settling a filtered row from its menu", async () => {
  const a = asking("a", 40);
  const b = asking("b", 30);
  world.set({
    threads: [a, b],
    menu: vi.fn(async () => "settle"),
    settle: vi.fn(async () => {
      world.set({ threads: [b] });
      return { _tag: "Success" as const, value: undefined };
    }),
  });
  await mount();
  await click(button("Needs you")!);
  await rightClick("mac:a");
  expect(rows()).toEqual(["mac:b"]);
  expect(document.activeElement).toBe(rowOf("mac:b"));
});

it("settles one chat on a double click, not the one that moves under the pointer", async () => {
  world.set({ threads: [chat("one"), chat("two"), chat("three")] });
  await mount();
  const settleButton = (key: string) => rowOf(key).querySelector('[aria-label="Settle chat"]')!;
  await click(settleButton("mac:one"), { detail: 1 });
  await click(settleButton("mac:two"), { detail: 2 });
  expect(world.state.settle).toHaveBeenCalledOnce();
  await click(settleButton("mac:two"), { detail: 1 });
  expect(world.state.settle).toHaveBeenCalledTimes(2);
});

it("renames on a double click only the chat both clicks were on", async () => {
  world.set({ threads: [chat("one"), chat("two")] });
  await mount();
  const doubleClick = (target: Element) =>
    act(async () => {
      target.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
  const field = () => container.querySelector<HTMLInputElement>('[aria-label="Chat title"]');
  // "two" has moved under the pointer by the second click.
  await click(rowOf("mac:two"), { detail: 1 });
  await click(rowOf("mac:one").querySelector('[aria-label="Settle chat"]')!, { detail: 1 });
  await click(rowOf("mac:two"), { detail: 2 });
  await doubleClick(rowOf("mac:two"));
  expect(field()).toBeNull();
  await click(rowOf("mac:two"), { detail: 1 });
  await click(rowOf("mac:two"), { detail: 2 });
  await doubleClick(rowOf("mac:two"));
  expect(field()?.value).toBe("Chat two");
});

it("opens each chat of a row of quick clicks, but not the one a settled chat uncovers", async () => {
  world.set({ threads: [chat("one"), chat("two"), chat("three")] });
  await mount();
  // A Mac counts quick clicks on across rows, so the second one arrives as a double click.
  await click(rowOf("mac:one"), { detail: 1 });
  await click(rowOf("mac:two"), { detail: 2 });
  expect(world.state.params.threadId).toBe("two");
  await click(rowOf("mac:three"), { detail: 3 });
  expect(world.state.params.threadId).toBe("three");
  await click(rowOf("mac:one").querySelector('[aria-label="Settle chat"]')!, { detail: 1 });
  await click(rowOf("mac:two"), { detail: 2 });
  expect(world.state.params.threadId).toBe("three");
});

it("stays on a chat refused before the row moves, and ignores a later shelf change", async () => {
  world.state.settle.mockImplementationOnce(async () =>
    AsyncResult.failure(Cause.fail(new Error("Busy"))),
  );
  world.set({ threads: [chat("a"), chat("b")] });
  await mount();
  await open("mac", "a");
  await click(rowOf("mac:a").querySelector('[aria-label="Settle chat"]')!);
  expect(world.state.params.threadId).toBe("a");
  await update({ threads: [chat("a", settled), chat("b")] });
  expect(world.state.params.threadId).toBe("a");
});

it("opens the next chat as each of five rows moves, before any computer replies", async () => {
  const ids = ["a", "b", "c", "d", "e", "f"];
  const replies: Array<() => void> = [];
  const settle = vi.fn(
    () =>
      new Promise<{ _tag: "Success"; value: undefined }>((resolve) =>
        replies.push(() => resolve({ _tag: "Success", value: undefined })),
      ),
  );
  const threads = (count: number) =>
    ids.map((id, index) =>
      chat(id, {
        latestUserMessageAt: `2026-01-02T00:${50 - index}:00.000Z`,
        ...(index < count ? settled : {}),
      }),
    );
  world.set({ threads: threads(0), settle });
  await mount();
  await open("mac", "a");
  for (let i = 0; i < 5; i++) {
    await click(rowOf(`mac:${ids[i]}`).querySelector('[aria-label="Settle chat"]')!);
    await update({ threads: threads(i + 1) });
    expect(world.state.params.threadId).toBe(ids[i + 1]);
  }
  expect(settle).toHaveBeenCalledTimes(5);
  await open("mac", "a");
  for (const reply of replies.toReversed()) await act(async () => reply());
  expect(world.state.params.threadId).toBe("a");
});

it("goes on to a chat that stays when two are settled in a row on a slow line", async () => {
  const at = (id: string, minute: number, more = {}) =>
    chat(id, { latestUserMessageAt: `2026-01-02T00:${minute}:00.000Z`, ...more });
  const landings: Array<() => void> = [];
  const settle = vi.fn(
    () =>
      new Promise<{ _tag: "Success"; value: undefined }>((resolve) =>
        landings.push(() => resolve({ _tag: "Success", value: undefined })),
      ),
  );
  world.set({ threads: [at("a", 40), at("b", 30), at("c", 20)], settle });
  await mount();
  await open("mac", "a");
  for (const key of ["mac:a", "mac:b"])
    await click(rowOf(key).querySelector('[aria-label="Settle chat"]')!);
  expect(settle).toHaveBeenCalledTimes(2);
  await update({ threads: [at("a", 40, settled), at("b", 30), at("c", 20)] });
  await act(async () => landings[0]!());
  await update({ threads: [at("a", 40, settled), at("b", 30, settled), at("c", 20)] });
  await act(async () => landings[1]!());
  expect(world.state.params.threadId).toBe("c");
});

it("keeps working boxes in place when one computer stops answering", async () => {
  localStorage.setItem("t3code:sidebar-layout:v2", JSON.stringify("boxes"));
  const remote = PRESENTATIONS.get(TOWER)!;
  const working = (id: string, environmentId: EnvironmentId, updatedAt: string) =>
    chat(id, {
      environmentId,
      updatedAt,
      latestUserMessageAt: updatedAt,
      runtime: {
        status: "running",
        activeRunId: RunId.make(id),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: null,
        lastError: null,
        updatedAt,
      },
    });
  const threads = [
    working("newer", TOWER, "2026-01-02T00:03:00.000Z"),
    working("older", MAC, "2026-01-02T00:02:00.000Z"),
    asking("question", 10),
  ];
  world.set({ threads });
  await mount();
  const order = ["mac:question", "tower:newer", "mac:older"];
  expect(rows()).toEqual(order);
  try {
    for (const phase of ["reconnecting", "offline", "connected"]) {
      remote.connection.phase = phase;
      await update({ threads: threads.map((thread) => ({ ...thread })) });
      expect(rows(), phase).toEqual(order);
      expect(container.textContent).toContain(
        phase === "connected" ? "Working" : "Working and away",
      );
    }
  } finally {
    remote.connection.phase = "connected";
  }
});

it("keeps the boxes still under the pointer too", async () => {
  localStorage.setItem("t3code:sidebar-layout:v2", JSON.stringify("boxes"));
  const at = (id: string, updatedAt: string, more = {}) =>
    chat(id, { latestUserMessageAt: "2026-01-02T00:00:00.000Z", updatedAt, ...more });
  const [a, b, c] = [
    at("a", "2026-01-02T00:03:00.000Z"),
    at("b", "2026-01-02T00:02:00.000Z"),
    at("c", "2026-01-02T00:01:00.000Z"),
  ];
  world.set({ threads: [a, b, c] });
  await mount();
  expect(rows()).toEqual(["mac:a", "mac:b", "mac:c"]);
  await hover("pointerover");
  await update({
    threads: [a, b, at("c", "2026-01-02T00:04:00.000Z", { hasPendingUserInput: true })],
  });
  expect(rows()).toEqual(["mac:a", "mac:b", "mac:c"]);
  await hover("pointerout");
  expect(rows()).toEqual(["mac:c", "mac:a", "mac:b"]);
});

const unread = (id: string, minute: number) =>
  chat(id, {
    latestUserMessageAt: `2026-01-02T00:${minute}:00.000Z`,
    lastVisitedAt: "2026-01-02T00:00:00.000Z",
    latestRun: {
      runId: RunId.make(`run:${id}`),
      status: "completed",
      requestedAt: null,
      startedAt: null,
      completedAt: `2026-01-02T00:${minute}:00.000Z`,
      assistantMessageId: null,
    },
  });
const settleOpen = (id: string) =>
  act(async () => {
    expect(settleAndAdvance({ environmentId: MAC, threadId: ThreadId.make(id) })).toBe(true);
  });

it("reveals an external chat outside the current filter, including a late shell", async () => {
  world.set({ threads: [chat("one")] });
  await mount();
  await open("mac", "one");
  await click(button("Needs you")!);
  expect(rows()).toEqual([]);
  await open("tower", "late");
  await update({ threads: [chat("one"), chat("late", { environmentId: TOWER, ...settled })] });
  expect(button("All")!.getAttribute("aria-pressed")).toBe("true");
  expect(rowOf("tower:late").hasAttribute("aria-current")).toBe(true);
  await search("late");
  await open("mac", "one");
  expect(container.querySelector<HTMLInputElement>('[aria-label="Search chats"]')!.value).toBe("");
  expect(rows()).toContain("mac:one");
});

it("waits for the matching route when the URL changes before the open chat", async () => {
  world.set({ threads: [chat("current"), unread("target", 40)] });
  await mount();
  await open("mac", "current");
  await click(button("Unread")!);
  await update({ pendingKey: "opening", locationKey: "/mac/current" });
  expect(button("Unread")!.getAttribute("aria-pressed")).toBe("true");
  await open("mac", "target");
  await update({ pendingKey: undefined, locationKey: "opening" });
  expect(rows()).toEqual(["mac:target"]);
});

it("reveals the current chat when picked again in the palette after filtering it out", async () => {
  world.set({ threads: [chat("current")] });
  await mount();
  await open("mac", "current");
  await click(button("Needs you")!);
  expect(rows()).toEqual([]);
  await update({ locationKey: "new-visit" });
  expect(rows()).toEqual(["mac:current"]);
});

it("brings the row of a chat opened outside the list into view once, not under the pointer", async () => {
  // The first 5 rows fit; each row is 40 high.
  const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
    this: Element,
  ) {
    const item = this.closest("[data-thread-item]");
    return item
      ? new DOMRect(0, rows().indexOf(item.getAttribute("data-thread-item")) * 40, 200, 40)
      : new DOMRect(0, 0, 200, 200);
  });
  const scroll = vi.mocked(HTMLElement.prototype.scrollIntoView);
  const minute = (id: string, at: number) =>
    chat(id, { latestUserMessageAt: `2026-01-02T00:${at}:00.000Z` });
  const chats = Array.from({ length: 12 }, (_, index) => minute(`n${index}`, 50 - index));
  try {
    world.set({ threads: chats });
    await mount();
    await open("mac", "n2");
    expect(scroll).not.toHaveBeenCalled();
    await open("mac", "n9");
    expect(scroll.mock.contexts).toEqual([rowOf("mac:n9")]);

    // The row moves while its chat stays open, or another page of it opens.
    scroll.mockClear();
    await update({ threads: [...chats.slice(0, 9), ...chats.slice(10), minute("n9", 20)] });
    await update({ locationKey: "changes" });
    expect(scroll).not.toHaveBeenCalled();

    // A new chat has no row until it is sent.
    await open("mac", "late");
    expect(scroll).not.toHaveBeenCalled();
    await hover("pointerover");
    await update({ threads: [...chats, minute("late", 10)] });
    expect(scroll).not.toHaveBeenCalled();
    await hover("pointerout");
    await vi.waitFor(() => expect(scroll.mock.contexts).toEqual([rowOf("mac:late")]));
  } finally {
    rect.mockRestore();
  }
});

it("gives up a deferred reveal after scrolling or clicking a row directly in the list", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
    this: Element,
  ) {
    const item = this.closest("[data-thread-item]");
    return item
      ? new DOMRect(0, rows().indexOf(item.getAttribute("data-thread-item")) * 40, 200, 40)
      : new DOMRect(0, 0, 200, 200);
  });
  const scroll = vi.mocked(HTMLElement.prototype.scrollIntoView);
  const minute = (id: string, at: number) =>
    chat(id, { latestUserMessageAt: `2026-01-02T00:${at}:00.000Z` });
  const chats = Array.from({ length: 12 }, (_, index) => minute(`n${index}`, 50 - index));
  try {
    world.set({ threads: chats });
    await mount();

    // Scrolling the list gives up any pending reveal so leaving the list never snaps back.
    await open("mac", "scrolled");
    await hover("pointerover");
    await update({ threads: [...chats, minute("scrolled", 11)] });
    await act(async () => {
      container
        .querySelector('[data-slot="sidebar-content"]')!
        .dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 120 }));
    });
    await hover("pointerout");
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(scroll).not.toHaveBeenCalled();

    // Clicking a row already in the list (even near its bottom edge) never jumps on pointer leave.
    scroll.mockClear();
    await hover("pointerover");
    await click(rowOf("mac:n5"));
    await open("mac", "n5");
    await hover("pointerout");
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(scroll).not.toHaveBeenCalled();
  } finally {
    rect.mockRestore();
    vi.useRealTimers();
  }
});

it("reveals a matching external chat past the first page and keeps its filter", async () => {
  const chats = Array.from({ length: 40 }, (_, i) => asking(`n${i}`, 59 - i));
  world.set({ threads: chats });
  await mount();
  await click(button("Needs you")!);
  expect(rows()).not.toContain("mac:n39");
  await open("mac", "n39");
  expect(button("Needs you")!.getAttribute("aria-pressed")).toBe("true");
  expect(highlighted()).toBe("mac:n39");
  expect(rows()).toContain("mac:n39");
});

const nextChat = (attention = false) =>
  act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        ...(attention
          ? { key: "ArrowDown", code: "ArrowDown", altKey: true }
          : { key: "]", code: "BracketRight", ...MOD }),
        shiftKey: true,
        cancelable: true,
      }),
    );
  });

it.each([false, true])(
  "traverses the results in order with Next chat (attention %s)",
  async (attention) => {
    const chats = [asking("a", 40), unread("hidden", 30), asking("b", 20)].map((thread, index) => ({
      ...thread,
      pinnedAt: thread.createdAt,
      pinOrderKey: `a${index}`,
    }));
    world.set({ threads: chats });
    await mount();
    await click(button("Needs you")!);
    await click(rowOf("mac:a"));
    await nextChat(attention);
    expect(world.state.params.threadId).toBe("b");
    expect(button("Needs you")!.getAttribute("aria-pressed")).toBe("true");
  },
);

it("clears an empty filter when Next chat opens a chat it hides", async () => {
  world.set({
    threads: [chat("a", { latestUserMessageAt: "2026-01-02T00:40:00.000Z" }), chat("b")],
  });
  await mount();
  await open("mac", "a");
  await click(button("Needs you")!);
  await nextChat();
  expect(world.state.params.threadId).toBe("b");
  expect(rows()).toContain("mac:b");
  expect(button("All")!.getAttribute("aria-pressed")).toBe("true");
});

it("settles from the opened unread result's position after the read mark arrives", async () => {
  const chats = [unread("earlier", 50), unread("a", 40), chat("hidden"), unread("c", 20)].map(
    (thread, index) => ({ ...thread, pinnedAt: thread.createdAt, pinOrderKey: `a${index}` }),
  );
  world.set({
    threads: chats,
    settle: vi.fn(async () => {
      world.set({
        threads: chats.map((thread) =>
          thread.id === "a" ? { ...thread, ...settled, pinnedAt: null } : thread,
        ),
      });
      return { _tag: "Success" as const, value: undefined };
    }),
  });
  await mount();
  await click(button("Unread")!);
  expect(rows()).toEqual(["mac:earlier", "mac:a", "mac:c"]);
  await click(rowOf("mac:a"));
  await update({
    threads: chats.map((thread) =>
      thread.id === "a" ? { ...thread, lastVisitedAt: "2026-01-02T01:00:00.000Z" } : thread,
    ),
  });
  expect(button("Unread")!.textContent).toBe("Unread2");
  expect.soft(rows()).toEqual(["mac:earlier", "mac:a", "mac:c"]);
  await settleOpen("a");
  expect(world.state.params.threadId).toBe("c");
  expect(rows()).toEqual(["mac:earlier", "mac:c"]);
  expect(highlighted()).toBe("mac:c");
});

it.each(["Unread", "Search"])(
  "stays put and reports finishing the last %s match",
  async (filter) => {
    const only = unread("target", 40);
    const other = chat("other");
    world.set({
      threads: [only, other],
      settle: vi.fn(async () => {
        world.set({ threads: [{ ...only, ...settled }, other] });
        return { _tag: "Success" as const, value: undefined };
      }),
    });
    await mount();
    if (filter === "Search") await search("target");
    else await click(button("Unread")!);
    await press("Enter");
    expect(world.state.params.threadId).toBe("target");
    await settleOpen("target");
    expect(world.state.params.threadId).toBe("target");
    expect(container.textContent).toContain("All done here");
    expect(rows()).not.toContain("mac:other");
    await press("Escape");
    expect(container.textContent).not.toContain("All done here");
    expect(rows()).toContain("mac:other");
  },
);

it("skips matches read elsewhere while the open result is being settled", async () => {
  const a = unread("a", 40);
  const b = unread("b", 30);
  const c = unread("c", 20);
  let finish!: () => void;
  world.set({
    threads: [a, b, c],
    settle: vi.fn(
      () =>
        new Promise<{ _tag: "Success"; value: undefined }>((resolve) => {
          finish = () => resolve({ _tag: "Success", value: undefined });
        }),
    ),
  });
  await mount();
  await click(button("Unread")!);
  await click(rowOf("mac:a"));
  await settleOpen("a");
  await update({
    threads: [{ ...a, ...settled }, { ...b, lastVisitedAt: "2026-01-02T01:00:00.000Z" }, c],
  });
  await act(async () => finish());
  expect(world.state.params.threadId).toBe("c");
});

it("reports finishing when the chat was already open before filtering", async () => {
  const only = unread("target", 40);
  world.set({
    threads: [only],
    settle: vi.fn(async () => {
      world.set({ threads: [{ ...only, ...settled }] });
      return { _tag: "Success" as const, value: undefined };
    }),
  });
  await mount();
  await open("mac", "target");
  await click(button("Unread")!);
  await click(rowOf("mac:target").querySelector('[aria-label="Settle chat"]')!);
  expect(container.textContent).toContain("All done here");
});

it("keeps Unread and Needs you filters active when opening or settling a chat", async () => {
  const [a, b, other] = [
    asking("a", 40),
    asking("b", 20),
    chat("other", {
      latestUserMessageAt: "2026-01-02T00:30:00.000Z",
      lastVisitedAt: "2026-01-02T00:25:00.000Z",
      latestRun: {
        runId: RunId.make("run:other"),
        status: "completed",
        requestedAt: "2026-01-02T00:29:00.000Z",
        startedAt: "2026-01-02T00:29:00.000Z",
        completedAt: "2026-01-02T00:30:00.000Z",
        assistantMessageId: null,
      },
    }),
  ];
  world.set({
    threads: [a, other, b],
    settle: vi.fn(async () => {
      world.set({ threads: [{ ...a, ...settled, hasPendingUserInput: false }, other, b] });
      return { _tag: "Success" as const, value: undefined };
    }),
  });
  await mount();
  await click(button("Needs you")!);
  expect(button("Needs you")!.getAttribute("aria-pressed")).toBe("true");
  expect(rows()).toEqual(["mac:a", "mac:b"]);

  await click(rowOf("mac:a"));
  expect(world.state.params.threadId).toBe("a");
  expect(button("Needs you")!.getAttribute("aria-pressed")).toBe("true");
  expect(rows()).toEqual(["mac:a", "mac:b"]);

  await click(rowOf("mac:a").querySelector('[aria-label="Settle chat"]')!);
  expect(world.state.params.threadId).toBe("b");
  expect(button("Needs you")!.getAttribute("aria-pressed")).toBe("true");
  expect(rows()).toEqual(["mac:b"]);
});

it("keeps answered chats in Needs you until the pointer leaves the list", async () => {
  const [a, b, c] = [asking("a", 40), asking("b", 30), asking("c", 20)] as const;
  const answered = (thread: ReturnType<typeof chat>) => ({
    ...thread,
    hasPendingUserInput: false,
    lastVisitedAt: "2026-01-02T01:00:00.000Z",
  });
  world.set({ threads: [a, b, c] });
  await mount();
  await click(button("Needs you")!);
  await hover("pointerover");
  await click(rowOf("mac:a"));
  await hover("pointerout");
  await update({ threads: [answered(a), b, c] });
  expect(rows()).toEqual(["mac:a", "mac:b", "mac:c"]);

  // The pointer comes back for the next one, which must not slip away as it is pressed.
  await hover("pointerover");
  await click(rowOf("mac:b"));
  await update({ threads: [answered(a), answered(b), c] });
  expect(rows()).toEqual(["mac:a", "mac:b", "mac:c"]);
  await click(rowOf("mac:c"));
  expect(rows()).toEqual(["mac:a", "mac:b", "mac:c"]);

  await hover("pointerout");
  expect(rows()).toEqual(["mac:c"]);
  await hover("pointerover");
  expect(rows()).toEqual(["mac:c"]);
});

it("leaves arrow keys on a filtered row's Settle button with that chat", async () => {
  world.set({ threads: [asking("a", 40), asking("b", 30)] });
  await mount();
  await click(button("Needs you")!);
  const settle = rowOf("mac:a").querySelector<HTMLButtonElement>('[aria-label="Settle chat"]')!;
  await act(async () => settle.focus());
  const arrow = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
  await act(async () => {
    settle.dispatchEvent(arrow);
  });
  expect(highlighted()).toBe("mac:a");
  expect(arrow.defaultPrevented).toBe(false);
  await click(document.activeElement!);
  expect(world.state.settle).toHaveBeenCalledWith(expect.objectContaining({ threadId: "a" }));
});

/** Presses as a browser does, which leaves out mousedown when pointerdown is prevented. */
const mouseDown = (target: Element) =>
  act(async () => {
    const init = { bubbles: true, cancelable: true, button: 0, detail: 1 };
    if (target.dispatchEvent(new MouseEvent("pointerdown", init)))
      target.dispatchEvent(new MouseEvent("mousedown", init));
  });

it.each(["mac:a", "mac:b"])(
  "opens a filtered row's Snooze menu and lets the mouse into the name being changed on %s",
  async (key) => {
    const threads = [asking("a", 40)];
    if (key === "mac:b") threads.push(asking("b", 30));
    world.set({ threads, menu: vi.fn(async () => "rename") });
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const frame = () =>
      act(async () => {
        vi.advanceTimersToNextFrame();
      });
    await mount();
    await click(button("Needs you")!);
    await mouseDown(rowOf("mac:a").querySelector('[aria-label="Snooze chat"]')!);
    // Base UI opens the menu and focuses it in consecutive frames. Our context menu
    // answers immediately, so make sure Snooze has focus before choosing Rename.
    await frame();
    const menu = document.querySelector('[role="menu"]');
    expect(menu?.textContent).toContain("Custom…");
    await frame();
    expect(menu?.contains(document.activeElement)).toBe(true);

    await rightClick(key);
    const name = rowOf(key).querySelector<HTMLInputElement>('[aria-label="Chat title"]')!;
    expect(name).toBe(document.activeElement);
    await frame();
    expect(name).toBe(document.activeElement);
    expect([name.selectionStart, name.selectionEnd]).toEqual([0, name.value.length]);
    const pressed = vi.fn();
    name.addEventListener("mousedown", pressed);
    await mouseDown(name);
    expect(pressed).toHaveBeenCalledOnce();
  },
);

it("keeps keyboard navigation working in a filter after cancelling or finishing inline rename", async () => {
  world.set({
    threads: [asking("a", 40), asking("b", 30)],
    menu: vi.fn(async () => "rename"),
  });
  await mount();
  await click(button("Needs you")!);
  expect(highlighted()).toBe("mac:a");

  await rightClick("mac:a");
  const renameInput = container.querySelector<HTMLInputElement>('[aria-label="Chat title"]');
  expect(renameInput).not.toBeNull();
  await act(async () => {
    renameInput!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  expect(container.querySelector('[aria-label="Chat title"]')).toBeNull();
  expect(document.activeElement).toBe(container.querySelector('input[aria-label="Search chats"]'));

  await act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
    );
  });
  expect(highlighted()).toBe("mac:b");
});

it("keeps the lead draft and opens the lead's pull requests while viewing a subagent", async () => {
  const lead = chat("lead", {
    pullRequests: [1, 2].map((number) => ({
      host: "forge.example",
      repository: "team/repo",
      number,
      url: `https://forge.example/team/repo/pull/${number}`,
      source: "manual",
      linkedAt: "2026-01-01T00:00:00.000Z",
      snapshot: null,
      stack: null,
    })),
  });
  const child = chat("child", {
    lineage: { rootThreadId: lead.id, parentThreadId: lead.id, relationshipToParent: "subagent" },
  });
  const draft = { environmentId: MAC, threadId: lead.id };
  const store = useComposerDraftStore.getState();
  store.setPrompt(draft, "Keep this");
  world.set({ threads: [lead, child] });
  await mount();
  try {
    await open("mac", "child");
    const row = rowOf("mac:lead");
    expect.soft(row.querySelector('[aria-label="Unsent draft"]')).not.toBeNull();
    await click(row.querySelector('button[aria-label*="more linked"]')!);
    expect(world.state.params.threadId).toBe("lead");
    expect(rowOf("mac:lead").querySelector('[aria-label="Unsent draft"]')).toBeNull();
    expect(store.getComposerDraft(draft)?.prompt).toBe("Keep this");
  } finally {
    await act(async () => store.clearComposerContent(draft));
  }
});

it("highlights and keeps visible the lead chat while viewing a subagent three levels deep", async () => {
  const lead = chat("lead", { latestUserMessageAt: "2026-01-01T00:00:00.000Z" });
  const l1 = chat("l1", {
    lineage: {
      rootThreadId: ThreadId.make("lead"),
      parentThreadId: ThreadId.make("lead"),
      relationshipToParent: "subagent",
    },
  });
  const l2 = chat("l2", {
    lineage: {
      rootThreadId: ThreadId.make("lead"),
      parentThreadId: ThreadId.make("l1"),
      relationshipToParent: "subagent",
    },
  });
  const l3 = chat("l3", {
    lineage: {
      rootThreadId: ThreadId.make("lead"),
      parentThreadId: ThreadId.make("l2"),
      relationshipToParent: "subagent",
    },
  });
  const newer = Array.from({ length: 35 }, (_, i) =>
    chat(`n${i}`, {
      latestUserMessageAt: `2026-01-02T00:${String(59 - i).padStart(2, "0")}:00.000Z`,
    }),
  );
  world.set({ threads: [...newer, lead, l1, l2, l3] });
  await mount();
  expect(rows()).not.toContain("mac:lead");

  await open("mac", "l3");
  expect(rows()).toContain("mac:lead");
  expect(rowOf("mac:lead").matches("[data-selected=true], [aria-current]")).toBe(true);

  await click(rowOf("mac:lead"));
  expect(world.state.params.threadId).toBe("lead");
});

it("keeps a woken snoozed chat visible past Show more instead of hiding it", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-01-02T01:00:00.000Z") });
  const newer = Array.from({ length: 35 }, (_, i) =>
    chat(`n${i}`, {
      latestUserMessageAt: `2026-01-02T00:${String(59 - i).padStart(2, "0")}:00.000Z`,
    }),
  );
  const sleeper = chat("sleeper", {
    latestUserMessageAt: "2026-01-01T12:00:00.000Z",
    lastVisitedAt: "2026-01-01T12:05:00.000Z",
    snoozedUntil: "2026-01-02T01:00:05.000Z",
  });
  world.set({ threads: [...newer, sleeper] });
  await mount();
  expect(rows()).not.toContain("mac:sleeper");

  await act(async () => vi.advanceTimersByTimeAsync(6_000));
  expect(rows()).toContain("mac:sleeper");
});

it.each([true, false])(
  "sets notificationsMuted=%s on just the selected chats that need it",
  async (mute) => {
    const menu = vi.fn(async (_items: readonly unknown[]) =>
      mute ? "mute-notifications" : "unmute-notifications",
    );
    const muted = { notificationsMuted: true } as const;
    const target = mute ? {} : muted;
    world.set({
      threads: [
        chat("same", target),
        chat("same", { environmentId: TOWER, ...target }),
        chat("other", mute ? muted : {}),
        chat("outside", target),
      ],
      menu,
    });
    await mount();
    for (const id of [MAC + ":same", TOWER + ":same", MAC + ":other"]) await click(rowOf(id), MOD);
    await rightClick(MAC + ":same");
    expect(menu.mock.calls[0]![0]).toContainEqual(
      expect.objectContaining({
        label: (mute ? "Mute" : "Unmute") + " notifications (2)",
      }),
    );
    expect(world.state.command.mock.calls.map(([args]) => args)).toEqual(
      [MAC, TOWER].map((environmentId) => ({
        environmentId,
        input: { threadId: "same", notificationsMuted: mute },
      })),
    );
  },
);

it("leaves a failed mute selected and still mutes the next chat", async () => {
  world.set({
    threads: [chat("first"), chat("second")],
    menu: vi.fn(async () => "mute-notifications"),
  });
  await mount();
  await click(rowOf(MAC + ":first"), MOD);
  await click(rowOf(MAC + ":second"), MOD);
  world.state.command.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Busy"))));
  await rightClick(MAC + ":first");
  expect(world.state.command).toHaveBeenCalledTimes(2);
  expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([MAC + ":first"]);
});

it("marks only the unread replies seen when the selection menu opened", async () => {
  const first = unread("first", 10);
  const second = { ...unread("second", 20), environmentId: TOWER };
  const seen = chat("seen");
  let pick = (_id: string) => {};
  const menu = vi.fn(
    (_items: readonly unknown[]) =>
      new Promise<string>((resolve) => {
        pick = resolve;
      }),
  );
  world.set({ threads: [first, second, seen], menu });
  await mount();
  for (const key of [MAC + ":first", TOWER + ":second", MAC + ":seen"])
    await click(rowOf(key), MOD);
  await rightClick(MAC + ":first");
  expect(menu.mock.calls[0]![0]).toContainEqual(
    expect.objectContaining({ label: "Mark read (2)" }),
  );
  expect(menu.mock.calls[0]![0]).toContainEqual(
    expect.objectContaining({ label: "Mark unread (1)" }),
  );
  await update({ threads: [unread("first", 30), second, unread("seen", 40)] });
  await act(async () => pick("mark-read"));
  expect(world.state.command.mock.calls.map(([args]) => args)).toEqual([
    { environmentId: MAC, input: { threadId: "first", visitedAt: first.latestRun!.completedAt } },
    {
      environmentId: TOWER,
      input: { threadId: "second", visitedAt: second.latestRun!.completedAt },
    },
  ]);
});

it("marks one reply read from the row without opening its chat", async () => {
  const first = unread("first", 10);
  world.set({ threads: [first], menu: vi.fn(async () => "mark-read") });
  await mount();
  await rightClick(MAC + ":first");
  expect(world.state.menu.mock.calls[0]![0]).toContainEqual(
    expect.objectContaining({ label: "Mark read" }),
  );
  expect(world.state.command).toHaveBeenCalledWith({
    environmentId: MAC,
    input: { threadId: "first", visitedAt: first.latestRun!.completedAt },
  });
  expect(world.state.pathname).toBe("/");
});

it.each(["new", "rename"])(
  "keeps a %s tab name once across interrupted computers",
  async (action) => {
    const { toastManager } = await import("./ui/toast");
    const add = vi.spyOn(toastManager, "add").mockReturnValue("notice");
    try {
      world.set({
        threads: [inTab(chat("one"), "Work"), inTab(chat("two", { environmentId: TOWER }), "Work")],
        menu: vi.fn(async () => "chat-tab:" + action),
      });
      await mount();
      world.state.command.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
      if (action === "new") {
        await click(rowOf(MAC + ":one"), MOD);
        await click(rowOf(TOWER + ":two"), MOD);
        await rightClick(MAC + ":one");
      } else {
        await act(async () => {
          chatTab("Work").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
        });
      }
      const field = tabNameField()!;
      await type(field, "My draft name");
      await act(async () => {
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(world.state.command).toHaveBeenCalledTimes(2);
      expect(add).toHaveBeenCalledTimes(1);
      expect(add.mock.calls[0]![0]).toMatchObject({
        title: "Check the tabs before trying again",
        description: "My draft name",
        timeout: 0,
        data: { whenNamesHidden: { description: "Tab name hidden." } },
      });
    } finally {
      add.mockRestore();
    }
  },
);

it.each([
  { name: "Evening", listFirst: false },
  { name: "WORK", listFirst: false },
  { name: "WORK", listFirst: true },
])(
  "no stale notice once the tab reads $name (list first: $listFirst)",
  async ({ name, listFirst }) => {
    const { toastManager } = await import("./ui/toast");
    const add = vi.spyOn(toastManager, "add").mockReturnValue("notice");
    const close = vi.spyOn(toastManager, "close").mockReturnValue(undefined);
    try {
      world.set({
        threads: [inTab(chat("one"), "Work")],
        menu: vi.fn(async () => "chat-tab:rename"),
      });
      await mount();
      let finish!: () => void;
      world.state.command.mockReturnValue(
        new Promise((resolve) => {
          finish = () => resolve(AsyncResult.failure(Cause.interrupt()));
        }),
      );
      await act(async () => {
        chatTab("Work").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      });
      const field = tabNameField()!;
      await type(field, name);
      await act(async () => {
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      const showRename = () => update({ threads: [inTab(chat("one"), name)] });
      if (listFirst) {
        await showRename();
        await act(async () => finish());
        expect(add).not.toHaveBeenCalled();
        return;
      }
      await act(async () => finish());
      expect(add).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();
      await showRename();
      await mount();
      expect(close).toHaveBeenCalledExactlyOnceWith("notice");
    } finally {
      add.mockRestore();
      close.mockRestore();
    }
  },
);
