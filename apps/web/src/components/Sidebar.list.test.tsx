// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useThreadSelectionStore } from "../threadSelectionStore";
import { makeThreadFixture, type ThreadFixtureOverrides } from "../test-fixtures";

const world = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    threads: [] as readonly unknown[],
    params: {} as Record<string, string>,
    pathname: "/",
    menu: vi.fn(async (_items: readonly unknown[]): Promise<string | null> => null),
    confirm: vi.fn(async () => true),
    command: vi.fn(async (_input: unknown): Promise<unknown> => ({ _tag: "Success" })),
    settle: vi.fn(async (_ref: unknown) => ({ _tag: "Success" as const, value: undefined })),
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
    useLocation: ({ select }: { select: (location: { pathname: string }) => unknown }) => {
      const pathname = useSyncExternalStore(subscribe, () => world.state.pathname);
      return select({ pathname });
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
const PRESENTATIONS = vi.hoisted(() => new Map<string, unknown>());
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
        command.startsWith("thread.jump.") ? [{ command, shortcut }] : [],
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
  SidebarStatusDock: (props: { needsYouCount: number; needsYouElsewhere: number }) => (
    <output data-bell>{`${props.needsYouCount} here, ${props.needsYouElsewhere} elsewhere`}</output>
  ),
}));
vi.mock("./sidebar/TerminalSessionList", () => ({
  TerminalSessionList: () => <p>Remote sessions list</p>,
}));

const { default: Sidebar } = await import("./Sidebar");
const { THREAD_JUMP_HINT_SHOW_DELAY_MS } = await import("./Sidebar.logic");
const { SidebarProvider } = await import("./ui/sidebar");
const { appAtomRegistry } = await import("../rpc/atomRegistry");
const { environmentServerConfigsAtom } = await import("../state/server");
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
