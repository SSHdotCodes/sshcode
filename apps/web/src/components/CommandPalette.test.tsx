// @vitest-environment jsdom

import * as Cause from "effect/Cause";
import { toastManager } from "./ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { OVERVIEW_ENABLED_STORAGE_KEY } from "@t3tools/client-runtime/overview";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { pendingThreadSearchJumpAtom } from "@t3tools/client-runtime/state/thread-search";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { useSharedPullRequestSummary } from "../state/pullRequests";
import * as queries from "../state/queries";
import * as archive from "../lib/archivedThreadsState";
import { makeThreadFixture } from "../test-fixtures";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const environmentId = EnvironmentId.make("computer");
const mocks = vi.hoisted(() => ({
  navigate: vi.fn(async (_target: unknown) => {}),
  threads: [] as unknown[],
  projects: [] as unknown[],
  activeThread: null as unknown,
  secondComputer: false,
  secondOffline: false,
  trackedClone: true,
  visibleItems: new Map<string, unknown[]>(),
  privacy: false,
  leadingStatus: vi.fn((_props: { thread: { id: string } }) => null),
  commands: {} as Record<string, (request: never) => Promise<unknown>>,
  setOpen: vi.fn(),
  focusAtEnd: vi.fn(),
  newProject: vi.fn(async (_input: unknown) => false),
  newThread: vi.fn(async (_project: unknown) => null),
  pickFolder: vi.fn(async (_options: unknown) => null as string | null),
}));

vi.mock("../composerHandleContext", () => ({
  useComposerHandleContext: () => ({ current: { focusAtEnd: mocks.focusAtEnd } }),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<object>()),
  useNavigate: () => mocks.navigate,
  useLocation: () => "/",
  useParams: () => null,
}));
// jsdom has no layout, so the real list would draw no rows.
vi.mock("@legendapp/list/react", () => ({
  LegendList: (props: {
    data: Array<{ key: string }>;
    renderItem: (row: { item: unknown }) => ReactNode;
  }) => props.data.map((item) => <div key={item.key}>{props.renderItem({ item })}</div>),
}));
vi.mock("./ThreadStatusIndicators", async (original) => ({
  ...(await original<object>()),
  ThreadRowLeadingStatus: mocks.leadingStatus,
  ThreadRowTrailingStatus: () => null,
  ThreadSearchPullRequestNumber: () => null,
}));
vi.mock("./ThreadCommandSubtitle", async (original) => ({
  ...(await original<object>()),
  ThreadCommandSubtitle: ({ isCurrent }: { isCurrent: boolean }) =>
    isCurrent ? "Current chat" : "A chat",
}));
vi.mock("../localApi", async (original) => ({
  ...(await original<object>()),
  readLocalApi: () => ({ dialogs: { pickFolder: mocks.pickFolder } }),
}));
vi.mock("../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: mocks.activeThread,
    defaultProjectRef: null,
    handleNewThread: mocks.newThread,
  }),
  useNewThreadHandler: () => mocks.newThread,
}));
vi.mock("../hooks/useNewProject", () => ({ useNewProject: () => mocks.newProject }));
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    canStartChatOn: () => true,
    newChatScratchEnvironmentId: () => null,
    preferredNewChatEnvironmentId: null,
    scratchWorkspaceRootFor: () => null,
    startScratchThread: async () => {},
    worktreesRootsFor: () => [],
  }),
}));
vi.mock("../hooks/usePrivacyMode", async () => {
  const { privacyLabel } = await import("@t3tools/client-runtime/privacy");
  return {
    usePrivacyMode: () => mocks.privacy,
    usePrivacyLabel: () => (kind: "Chat", identity: string, label: string) =>
      privacyLabel(mocks.privacy, kind, identity, label),
    usePrivateComputers: <T,>(computers: T) => computers,
  };
});
vi.mock("../hooks/useOpenChatBeside", () => ({ useOpenChatBeside: () => async () => {} }));
vi.mock("../hooks/useOpenPanelPullRequestUrl", () => ({
  useOpenPanelPullRequestUrl: () => null,
}));
vi.mock("../state/terminalHandoff", () => ({ useTerminalHandoff: () => ({ showAction: false }) }));
vi.mock("../state/entities", async (original) => ({
  ...(await original<object>()),
  useProjects: () => mocks.projects,
  useServerConfigs: () => new Map(),
  useCommandPaletteThreadShells: () => mocks.threads,
  useThreadVisibleTurnItems: (ref: { environmentId: string; threadId: string } | null) =>
    ref ? (mocks.visibleItems.get(`${ref.environmentId}:${ref.threadId}`) ?? []) : [],
  waitForProject: async () => null,
}));
vi.mock("../state/environments", async (original) => {
  const environment = {
    environmentId: "computer",
    label: "This computer",
    displayUrl: null,
    entry: { target: { _tag: "PrimaryConnectionTarget" } },
    connection: { phase: "connected" },
    serverConfig: {
      environment: {
        platform: { os: "darwin" },
        capabilities: {
          get projectCloneTracking() {
            return mocks.trackedClone;
          },
        },
      },
      newProjectsRoot: "/work",
      settings: { addProjectBaseDirectory: "~/code" },
      providers: [],
    },
  };
  const environments = [environment];
  const both = [environment, { ...environment, environmentId: "second", label: "Second computer" }];
  const offline = [environment, { ...both[1], connection: { phase: "reconnecting" } }];
  return {
    ...(await original<object>()),
    useEnvironments: () => ({
      environments: mocks.secondOffline ? offline : mocks.secondComputer ? both : environments,
    }),
    usePrimaryEnvironmentId: () => "computer",
  };
});
vi.mock("../state/filesystem", () => ({
  filesystemEnvironment: { browse: () => "browse" },
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("../state/query", async () => {
  const Option = await import("effect/Option");
  const answers: Record<string, unknown> = {
    browse: { parentPath: "/Users/me/code", entries: [] },
    discovery: {
      sourceControlProviders: [
        {
          kind: "github",
          label: "GitHub",
          status: "available",
          auth: { status: "authenticated", account: Option.none() },
        },
      ],
      versionControlSystems: [],
    },
  };
  return {
    useEnvironmentQuery: (query: string | null) => ({
      data: query === null ? null : answers[query],
      error: null,
      isPending: false,
    }),
  };
});
vi.mock("../state/projects", () => ({ projectEnvironment: { create: "create" } }));
vi.mock("../state/sourceControl", () => ({
  sourceControlEnvironment: {
    discovery: () => "discovery",
    repository: "repository",
    cloneRepository: "cloneRepository",
    startProjectClone: "startProjectClone",
  },
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (request: never) =>
    mocks.commands[command]?.(request) ?? new Promise(() => {}),
}));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: (query: unknown) => (request: never) =>
    typeof query === "string" && mocks.commands[query]
      ? mocks.commands[query](request)
      : Promise.resolve(undefined),
}));
vi.mock("~/state/session", async (original) => ({
  ...(await original<object>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

import {
  buildCommandPaletteRows,
  type CommandPaletteActionItem,
  type SearchOverlayMode,
} from "./CommandPalette.logic";
import { CommandPaletteVirtualizedResults } from "./CommandPaletteResults";
import { CommandPaletteDialog } from "./CommandPalette";
import { Command, CommandDialog } from "./ui/command";

let root: Root;
let container: HTMLDivElement;

const palette = (opening = 1, open = true, returnFocusTarget: Element | null = null) => (
  <CommandDialog open={open}>
    <CommandPaletteDialog
      opening={opening}
      returnFocusTarget={returnFocusTarget}
      mode={"command" satisfies SearchOverlayMode}
      openIntent={null}
      setOpen={mocks.setOpen}
      openOverlayMode={() => {}}
      clearOpenIntent={() => {}}
    />
  </CommandDialog>
);
const show = (...args: Parameters<typeof palette>) =>
  act(async () => root.render(palette(...args)));
const field = () => document.querySelector<HTMLInputElement>("[data-command-palette] input")!;
const put = (text: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
  field().dispatchEvent(new Event("input", { bubbles: true }));
};
const type = (text: string) => act(async () => put(text));
const press = (key: string) =>
  act(async () => {
    field().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
const enterKey = (options: KeyboardEventInit = {}) =>
  field().dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options }),
  );
const enter = (options?: KeyboardEventInit) => act(async () => void enterKey(options));
const click = (label: string) =>
  act(async () => {
    const found = [...document.querySelectorAll<HTMLElement>("[role=option], button")].find(
      (element) => element.textContent?.startsWith(label) || element.ariaLabel === label,
    );
    if (!found) throw new Error(`No "${label}" in: ${document.body.textContent}`);
    found.click();
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  mocks.threads = [];
  mocks.projects = [];
  mocks.activeThread = null;
  mocks.secondComputer = false;
  mocks.secondOffline = false;
  mocks.trackedClone = true;
  mocks.visibleItems.clear();
  mocks.privacy = false;
  mocks.commands = {};
  mocks.navigate.mockClear();
  mocks.setOpen.mockClear();
  mocks.newThread.mockClear();
  mocks.newProject.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete (window as { desktopBridge?: unknown }).desktopBridge;
  vi.unstubAllGlobals();
});

const deferred = <A,>() => {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => (resolve = done));
  return { promise, resolve };
};
const chat = (id: string, title: string) => ({
  id: ThreadId.make(id),
  environmentId,
  projectId: ProjectId.make("project"),
  title,
  archivedAt: null,
  deletedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  latestUserMessageAt: null,
  latestRun: null,
  branch: null,
  worktreePath: null,
  runtime: null,
  pullRequests: [],
  lineage: { relationshipToParent: null },
  modelSelection: { instanceId: "codex", model: "gpt" },
  source: {},
});
const openLocalFolder = async () => {
  await click("Add project");
  await click("Local folder");
};

it("copies only the open chat's finished reply, with Markdown and file citations intact", async () => {
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const finished = {
    type: "assistant_message",
    status: "completed",
    streaming: false,
    text: "Earlier",
  };
  const thread = { ...chat("one", "Report"), source: { latestVisibleMessage: { id: "reply" } } };
  const final = {
    ...finished,
    messageId: "reply",
    text: '**Ready**\n\n:codex-file-citation{path="files/check.txt" purpose="output"}',
  };
  const shown = () => document.body.textContent?.includes("Copy last reply");
  try {
    mocks.activeThread = thread;
    mocks.visibleItems.set("computer:one", [
      { item: finished },
      { item: { ...final, streaming: true } },
    ]);
    await show();
    await type(">copy last reply");
    expect(shown()).toBe(false);
    mocks.activeThread = { ...thread, runtime: { status: "running" } };
    mocks.visibleItems.set("computer:one", [{ item: finished }, { item: final }]);
    await show();
    expect(shown()).toBe(false);
    mocks.activeThread = thread;
    await show();
    expect(shown()).toBe(true);
    mocks.activeThread = { ...thread, source: { latestVisibleMessage: { id: "newer" } } };
    await show();
    expect(shown()).toBe(false);
    mocks.activeThread = { ...thread, environmentId: "other" };
    await show();
    expect(shown()).toBe(false);
    mocks.activeThread = thread;
    mocks.visibleItems.set("computer:one", [
      { item: final },
      { item: { ...finished, messageId: "retry", status: "cancelled", text: "" } },
    ]);
    await show();
    expect(shown()).toBe(true);
    await enter();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(
      "**Ready**\n\n[check.txt](<files/check.txt>)",
    );
  } finally {
    Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("opens the Board and Overview, which the chat list may not link to", async () => {
  await show();
  await type("board");
  await click("Open Board");
  expect(mocks.navigate).toHaveBeenLastCalledWith({ to: "/board" });
  await show(2);
  await type("overview");
  await click("Open Overview");
  expect(mocks.navigate).toHaveBeenLastCalledWith({ to: "/overview" });

  localStorage.setItem(OVERVIEW_ENABLED_STORAGE_KEY, "false");
  await act(async () => root.unmount());
  root = createRoot(container);
  await show(3);
  await type("overview");
  expect(document.body.textContent).not.toContain("Open Overview");
});

it.each([
  ["/work/Café Desk", "/work/Café Desk"],
  ["~/Documents/Notes", "~/Documents/Notes"],
  ["my-app", "~/code/my-app"],
])(
  "adds the intended folder when pasting %s into the initial directory",
  async (path, expected) => {
    const create = vi.fn(async () => AsyncResult.success({}));
    mocks.commands.create = create;
    await show();
    await openLocalFolder();
    const input = field();
    input.setSelectionRange(input.value.length, input.value.length);
    await act(async () => {
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", { value: { getData: () => path } });
      // jsdom has no native paste. Insert at the resulting selection unless the app handled it.
      if (input.dispatchEvent(paste)) {
        put(
          input.value.slice(0, input.selectionStart!) +
            path +
            input.value.slice(input.selectionEnd!),
        );
      }
    });
    await enter();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ workspaceRoot: expected }) }),
    );
  },
);

it("returns a dismissed palette to the selection it covered, while Focus composer still moves there", async () => {
  mocks.activeThread = chat("lead", "Fix the parser");
  const search = document.body.appendChild(document.createElement("input"));
  search.value = "Fix the parser";
  const composer = document.body.appendChild(document.createElement("textarea"));
  mocks.focusAtEnd.mockImplementation(() => composer.focus());
  try {
    search.focus();
    search.setSelectionRange(8, 14);
    await show(1, true, search);
    act(() => field().focus());
    await show(1, false, search);
    expect(document.activeElement).toBe(search);
    expect(search.value.slice(search.selectionStart!, search.selectionEnd!)).toBe("parser");

    await show(2, true, search);
    act(() => {
      field().focus();
      put(">Focus composer");
    });
    await enter();
    await show(2, false, search);
    expect(document.activeElement).toBe(composer);
  } finally {
    mocks.focusAtEnd.mockReset();
    search.remove();
    composer.remove();
  }
});

it("returns to the open dialog the palette covered, even in a chat with a composer", async () => {
  const dialog = document.body.appendChild(document.createElement("div"));
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("data-open", "");
  const date = dialog.appendChild(document.createElement("input"));
  const composer = document.body.appendChild(document.createElement("textarea"));
  mocks.focusAtEnd.mockImplementation(() => composer.focus());
  try {
    date.focus();
    await show(1, true, date);
    act(() => field().focus());
    expect(document.activeElement).toBe(field());
    await show(1, false, date);
    expect(document.activeElement).toBe(date);
  } finally {
    mocks.focusAtEnd.mockReset();
    dialog.remove();
    composer.remove();
  }
});

it("keeps browsing the home directory after deleting the slash in ~/", async () => {
  const create = vi.fn(async () => AsyncResult.success({}));
  mocks.commands.create = create;
  await show();
  await openLocalFolder();
  await type("~/");
  await type("~");
  expect(field().value).toBe("~");
  expect(document.body.textContent).toContain("Directories");
  await enter();
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ workspaceRoot: "/Users/me/code" }),
    }),
  );
});

it("adds no folder while Enter only confirms a Japanese conversion", async () => {
  const create = vi.fn(async () => AsyncResult.success({}));
  mocks.commands.create = create;
  await show();
  await openLocalFolder();
  await type("~/code/資料");
  await enter({ isComposing: true });
  await enter({ keyCode: 229 } as KeyboardEventInit);
  expect(create).not.toHaveBeenCalled();
  await enter();
  expect(create).toHaveBeenCalledOnce();
});

it("adds a project once when Enter is pressed twice", async () => {
  const added = deferred<unknown>();
  const create = vi.fn(() => added.promise);
  mocks.commands.create = create;
  await show();
  await openLocalFolder();
  await type("~/code/app");
  await enter();
  await enter();
  expect(create).toHaveBeenCalledOnce();

  // A search opened since then is not closed by the answer.
  await show(2);
  await act(async () => added.resolve(AsyncResult.success({})));
  expect(mocks.newThread).toHaveBeenCalledOnce();
  expect(mocks.setOpen).not.toHaveBeenCalled();
});

it("allows a second try after creating a project fails and keeps a reopened palette open", async () => {
  const pending = deferred<boolean>();
  mocks.newProject.mockResolvedValueOnce(false).mockReturnValueOnce(pending.promise);
  await show();
  await click("New project");
  await type("Notebook");
  await enter();
  await type("Notebook Two");
  await enter();
  await enter();
  expect(mocks.newProject).toHaveBeenCalledTimes(2);
  expect(mocks.newProject).toHaveBeenLastCalledWith({
    name: "Notebook Two",
    environmentId,
    publishTo: null,
  });
  await show(2);
  await act(async () => pending.resolve(true));
  expect(mocks.setOpen).not.toHaveBeenCalled();
});

it("keeps the folder picker available after a failed attempt", async () => {
  Object.defineProperty(window, "desktopBridge", { configurable: true, value: {} });
  mocks.pickFolder
    .mockRejectedValueOnce(new Error("Picker busy"))
    .mockResolvedValueOnce("/work/retry");
  const create = vi.fn(async () => AsyncResult.success({}));
  mocks.commands.create = create;
  await show();
  await openLocalFolder();
  await click("Open in ");
  expect(create).not.toHaveBeenCalled();
  await click("Open in ");
  expect(create).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      input: expect.objectContaining({ workspaceRoot: "/work/retry" }),
    }),
  );
});

it("forgets a repository lookup once the person went back", async () => {
  const lookup = deferred<unknown>();
  mocks.commands.repository = () => lookup.promise;
  await show();
  await click("Add project");
  await click("GitHub repository");
  await type("owner/repo");
  await enter();
  await click("Back");
  await click("Back");
  await type("my notes");
  await act(async () =>
    lookup.resolve(
      AsyncResult.success({
        nameWithOwner: "owner/repo",
        url: "https://github.com/owner/repo",
        sshUrl: "git@github.com:owner/repo.git",
      }),
    ),
  );
  expect(field().value).toBe("my notes");
});

it("clones into the folder picked in the Finder instead of adding that folder", async () => {
  Object.defineProperty(window, "desktopBridge", { configurable: true, value: {} });
  const create = vi.fn(async () => AsyncResult.success({}));
  const clone = vi.fn(async (_request: unknown) => AsyncResult.success({}));
  mocks.commands.create = create;
  mocks.commands.startProjectClone = clone;
  mocks.pickFolder.mockResolvedValueOnce("/Users/me/work");
  await show();
  await click("Add project");
  await click("Git URL");
  await type("https://github.com/owner/repo.git");
  await enter();
  expect(field().value).toBe("~/code/repo");
  await click("Open in ");
  expect(create).not.toHaveBeenCalled();
  expect(field().value).toBe("/Users/me/work/repo");
  await enter();
  expect(clone).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ destinationPath: "/Users/me/work/repo" }),
    }),
  );
});

it("jumps to the latest message match when a chat stays in the results", async () => {
  const thread = chat("shared", "Writing notes");
  mocks.threads = [thread];
  const search = vi.spyOn(queries, "useThreadSearch").mockImplementation((_, query) => ({
    matches: query
      ? [
          {
            environmentId,
            threadId: thread.id,
            projectId: thread.projectId,
            messageId: MessageId.make("hit-" + query),
            messageCreatedAt: null,
            source: "assistant",
            snippet: query,
          },
        ]
      : [],
    query,
    failed: false,
    isPending: false,
    pagination: undefined,
  }));
  try {
    await show();
    await type("otter");
    expect(document.body.textContent).toContain("Writing notes");
    await type("otters");
    await enter();
    expect(appAtomRegistry.get(pendingThreadSearchJumpAtom)).toMatchObject({
      environmentId,
      threadId: thread.id,
      messageId: "hit-otters",
    });
  } finally {
    search.mockRestore();
    appAtomRegistry.set(pendingThreadSearchJumpAtom, null);
  }
});

it("opens the chat that was typed, also when Enter comes before the list has caught up", async () => {
  mocks.threads = [
    { ...chat("1", "Alpha tests"), updatedAt: "2026-01-02T00:00:00.000Z" },
    chat("2", "Alphabet soup"),
  ];
  await show();
  await type("alpha");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  put("alphabet");
  enterKey();
  await new Promise((resolve) => setTimeout(resolve, 100));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  expect(mocks.navigate).toHaveBeenCalledOnce();
  expect(mocks.navigate.mock.lastCall![0]).toMatchObject({ params: { threadId: "2" } });
});

const project = {
  id: ProjectId.make("project"),
  environmentId,
  title: "Harbor",
  workspaceRoot: "/Users/me/code/harbor",
  isScratch: false,
  repositoryIdentity: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const subagentChat = {
  ...chat("sub", "Read the parser"),
  updatedAt: "2026-01-03T00:00:00.000Z",
  latestUserMessageAt: "2026-01-03T00:00:00.000Z",
  lineage: { relationshipToParent: "subagent" },
};

it("finds working chats by status and title, and follows changes while the palette stays open", async () => {
  const running = { status: "running" };
  const retry = { status: "failed", retryAt: "2026-01-02T00:00:00.000Z" };
  const lead = { ...chat("lead", "Parser work"), runtime: running };
  mocks.threads = [
    lead,
    { ...chat("retry", "Parser retry"), runtime: retry },
    { ...chat("other", "Paint icons"), runtime: running },
    { ...chat("input", "Parser question"), runtime: running, hasPendingUserInput: true },
    {
      ...chat("wait", "Parser monitor"),
      runtime: running,
      source: {
        activityRunStatus: "running",
        pendingRuntimeRequest: null,
        turnWait: { subagents: 2 },
      },
    },
    {
      ...chat("paused", "Parser team"),
      runtime: { status: "ready" },
      source: {
        pendingBackgroundTasks: [
          {
            taskId: "a",
            kind: "subagent",
            usageLimitPause: { resetAt: "2026-01-02T00:00:00.000Z", planName: "Codex" },
          },
        ],
      },
    },
    { ...chat("offline", "Parser offline"), environmentId: "offline", runtime: running },
    { ...chat("archived", "Parser archive"), archivedAt: lead.updatedAt, runtime: running },
    { ...subagentChat, runtime: running },
  ];
  await show();
  await type("is:working");
  const results = () =>
    [...document.querySelectorAll('[role="option"]')].map((row) => row.textContent).join(" ");
  expect(results()).toContain("Paint icons");
  await type("IS:Working parser");
  expect(results()).toContain("Parser work");
  expect(results()).toContain("Parser retry");
  expect(results()).not.toMatch(/icons|question|monitor|offline|archive|Read the parser/);
  mocks.threads = mocks.threads.slice(1);
  await show();
  expect(results()).not.toContain("Parser work");
  await type("is:waiting");
  expect(results()).toContain("Parser monitor");
  expect(results()).toContain("Parser team");
  await type("is:ready");
  expect(results()).not.toContain("Parser team");
  await type("is:input");
  expect(results()).toContain("Parser question");
  await type("is:subagent is:working parser");
  expect(results()).toContain("Read the parser");
  await enter();
  expect(mocks.navigate.mock.lastCall?.[0]).toMatchObject({ params: { threadId: "sub" } });
});

it.each(["is:ready", "fernleaf"])(
  "opens the highlighted computer's chat when IDs coincide in %s",
  async (query) => {
    mocks.secondComputer = true;
    mocks.threads = [
      { ...chat("same", "Fernleaf plans"), updatedAt: "2026-01-02T00:00:00.000Z" },
      { ...chat("same", "Fernleaf notes"), environmentId: "second" },
    ];
    mocks.activeThread = mocks.threads[0];
    await show();
    await type(query);
    const results = (selector = "") =>
      [...document.querySelectorAll(`[role=option]${selector}`)].map((row) => row.textContent);
    expect(results()).toEqual([
      expect.stringContaining("Fernleaf plans"),
      expect.stringContaining("Fernleaf notes"),
    ]);
    expect(results().filter((row) => row?.includes("Current chat"))).toEqual([
      expect.stringContaining("Fernleaf plans"),
    ]);
    const down = () =>
      act(async () => {
        field().dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
        );
      });
    await down();
    await down();
    expect(results("[data-active]")).toEqual([expect.stringContaining("Fernleaf notes")]);
    await enter();
    expect(mocks.navigate.mock.lastCall?.[0]).toMatchObject({
      params: { environmentId: "second", threadId: "same" },
    });
  },
);

it("separates usage limits from failures without changing ordinary searches", async () => {
  const failed = { status: "failed" };
  mocks.threads = [
    { ...chat("one", "Quota"), runtime: { ...failed, lastErrorClass: "usage_limit" } },
    { ...chat("two", "Missing tool"), runtime: failed },
    chat("three", "is:feature"),
  ];
  await show();
  await type("is:limited");
  expect(document.body.textContent).toContain("Quota");
  expect(document.body.textContent).not.toContain("Missing tool");
  await type("is:failed");
  expect(document.body.textContent).toContain("Missing tool");
  expect(document.body.textContent).not.toContain("Quota");
  await type("is:feature");
  expect(document.body.textContent).toContain("is:feature");
});

it("opens a project on the person's newest chat, not on a subagent's", async () => {
  mocks.projects = [project];
  mocks.threads = [chat("lead", "Fix the parser"), subagentChat];
  await show();
  await type("harbor");
  await enter();
  expect(mocks.navigate.mock.lastCall?.[0]).toMatchObject({ params: { threadId: "lead" } });
});

it("opens a folder that is a project already on the person's newest chat", async () => {
  mocks.projects = [project];
  mocks.threads = [chat("lead", "Fix the parser"), subagentChat];
  await show();
  await openLocalFolder();
  await type("/Users/me/code/harbor");
  await enter();
  expect(mocks.navigate.mock.lastCall?.[0]).toMatchObject({ params: { threadId: "lead" } });
});

it("reads subagent titles for Open beside only when the submenu opens", async () => {
  const title = vi.fn(() => "Check the compiler");
  const other = {
    ...subagentChat,
    get title() {
      return title();
    },
  };
  mocks.projects = [project];
  mocks.activeThread = chat("lead", "Fix the parser");
  mocks.threads = [mocks.activeThread, other];
  await show();
  await type("open beside");
  expect(title).not.toHaveBeenCalled();
  await click("Open beside");
  expect(document.body.textContent).toContain("Check the compiler");
  expect(document.body.textContent).not.toContain("Fix the parser");
  await type("compiler");
  expect(document.body.textContent).toContain("Check the compiler");
});

it("hides chat and project names everywhere while the screen is recorded", async () => {
  mocks.privacy = true;
  mocks.projects = [project];
  mocks.activeThread = chat("lead", "Fix the parser");
  mocks.threads = [mocks.activeThread, chat("other", "Salary letter")];
  await show();
  const shown = () => document.querySelector("[data-command-palette]")!.textContent;
  expect(shown()).toContain("New chat in this project");
  expect(shown()).not.toMatch(/Harbor|Salary letter|parser/);
  const alias = privacyLabel(true, "Chat", "other", "");
  await type(alias);
  expect(shown()).toContain(alias);
  expect(shown()).not.toContain(privacyLabel(true, "Chat", "lead", ""));
  await type("");
  await click("Open beside");
  expect(shown()).not.toMatch(/Harbor|Salary letter/);
  expect(shown()).toContain(privacyLabel(true, "Chat", "other", ""));
  await type(alias);
  expect(shown()).toContain(alias);
  mocks.privacy = false;
  await show();
  expect(shown()).toContain("No matching");
  mocks.privacy = true;
  await show();
  expect(shown()).toContain(alias);
  await type("Salary");
  expect(shown()).toContain(alias);
  expect(shown()).not.toContain("Salary letter");
});

it("finds the project name from the chat header in search and New chat in while recording", async () => {
  mocks.privacy = true;
  mocks.projects = [project];
  const alias = privacyLabel(true, "Project", project.id, "");
  await show();
  const options = () => document.querySelector("[data-command-palette]")!.textContent;
  await type(alias);
  expect(options()).toContain(alias);
  await type("New chat in");
  await click("New chat in…");
  await type(alias);
  expect(options()).toContain(alias);
  expect(options()).not.toContain(project.title);
});

it.each([0, 1])(
  "keeps the chat under the pointer on row %i when the other computer answers",
  async (index) => {
    mocks.secondComputer = true;
    const first = chat("same", "Lamp desk");
    const next = chat("next", "Lamp rack");
    const late = { ...chat("same", "Lamp"), environmentId: EnvironmentId.make("second") };
    // The list can change after a server has returned its first page too.
    let pending = index === 1;
    const search = vi.spyOn(queries, "useThreadSearch").mockImplementation((_, query) => ({
      matches: [],
      query,
      failed: false,
      isPending: pending,
      pagination: undefined,
    }));
    const rows = () => [...document.querySelectorAll<HTMLElement>("[role=option]")];
    try {
      mocks.threads = [first, next];
      await show();
      await type("lamp");
      const pointed = rows()[index]!;
      const label = pointed.textContent;
      await act(async () => {
        pointed.dispatchEvent(
          new MouseEvent("mousemove", { bubbles: true, clientX: 10, clientY: 20 }),
        );
      });
      pending = false;
      mocks.threads = [late, first, next];
      await show();
      expect(rows()[index]?.textContent).toBe(label);
      expect(rows()).toHaveLength(3);
      await act(async () => rows()[index]!.click());
      expect(mocks.navigate.mock.lastCall?.[0]).toMatchObject({
        params: { environmentId, threadId: index === 0 ? first.id : next.id },
      });
      if (index === 0) {
        await act(async () => {
          rows()[0]!.dispatchEvent(
            new MouseEvent("mouseout", { bubbles: true, relatedTarget: field() }),
          );
        });
      } else {
        await type("lam");
      }
      expect(rows()[0]?.textContent).toMatch(/^Lamp(?! desk| rack)/);
    } finally {
      search.mockRestore();
    }
  },
);

it.each(["", "is:working", "is:working alpha", "alpha"])(
  "keeps the pointed chat in place when a chat joins or leaves %j",
  async (query) => {
    const [first, second, third, newChat] = ["one", "two", "three", "new"].map((id, index) => ({
      ...chat(id, `alpha ${id}`),
      runtime: { status: "running" },
      updatedAt: `2026-01-0${index === 3 ? 9 : 5 - index}T00:00:00.000Z`,
    }));
    mocks.threads = [first, second, third];
    await show();
    if (query) await type(query);
    const rows = () =>
      [...document.querySelectorAll<HTMLElement>("[role=option]")].filter((row) =>
        row.textContent?.includes("alpha "),
      );
    expect(rows()[1]?.textContent).toContain("alpha two");
    await act(async () => {
      rows()[1]!.dispatchEvent(
        new MouseEvent("mousemove", { bubbles: true, clientX: 10, clientY: 20 }),
      );
    });
    mocks.threads = [newChat, first, second, third];
    await show();
    expect(rows()[1]?.textContent).toContain("alpha two");
    mocks.threads = [newChat, second, third];
    await show();
    expect(rows()[1]?.textContent).toContain("alpha two");
    await act(async () => rows()[1]!.click());
    expect(mocks.navigate.mock.lastCall?.[0]).toMatchObject({ params: { threadId: "two" } });
  },
);

it("keeps the highlight on a chat while others move past it", async () => {
  const chats = ["one", "two", "three"].map((id, index) => ({
    ...chat(id, `alpha ${id}`),
    updatedAt: `2026-01-0${5 - index}T00:00:00.000Z`,
  }));
  const rows = () =>
    [...document.querySelectorAll("[role=option]")].map(
      (row) => /alpha (one|two|three)/.exec(row.textContent ?? "")?.[1],
    );
  mocks.threads = chats;
  await show();
  await type("alpha");
  await press("ArrowDown");
  const active = () => document.querySelector("[role=option][data-active]")?.textContent;
  expect(active()).toContain("alpha one");
  mocks.leadingStatus.mockClear();
  await press("ArrowDown");
  expect(active()).toContain("alpha two");
  expect(mocks.leadingStatus.mock.calls.map(([{ thread }]) => thread.id)).not.toContain("three");
  expect(rows()).toEqual(["one", "two", "three"]);

  // An agent finishes in the last chat, which goes to the top.
  mocks.threads = [chats[0], chats[1], { ...chats[2], updatedAt: "2026-01-09T00:00:00.000Z" }];
  await show();
  expect(rows()).toEqual(["three", "one", "two"]);
  await enter();
  expect(mocks.navigate.mock.lastCall?.[0]).toMatchObject({ params: { threadId: "two" } });

  // The arrows go on from that chat, too.
  await press("ArrowUp");
  await enter();
  expect(mocks.navigate.mock.lastCall?.[0]).toMatchObject({ params: { threadId: "one" } });
  await press("ArrowDown");
  await press("ArrowDown");
  await enter();
  expect(mocks.navigate.mock.lastCall?.[0]).toMatchObject({ params: { threadId: "three" } });
});

it("does not open a different chat when the chosen chat stops matching before Enter", async () => {
  const chats = ["one", "two", "three"].map((id, index) => ({
    ...chat(id, `alpha ${id}`),
    runtime: { status: "running" },
    updatedAt: `2026-01-0${5 - index}T00:00:00.000Z`,
  }));
  mocks.threads = chats;
  await show();
  await type("is:working");
  await press("ArrowDown");
  await press("ArrowDown");
  const active = () => document.querySelector("[role=option][data-active]")?.textContent;
  expect(active()).toContain("alpha two");
  mocks.threads = [chats[0], chats[2]];
  await show();
  await enter();
  expect(mocks.navigate).not.toHaveBeenCalled();
  expect(active()).toBeUndefined();
  // A reconnect can briefly empty the list entirely.
  mocks.threads = [];
  await show();
  mocks.threads = [chats[0], chats[2]];
  await show();
  await enter();
  expect(mocks.navigate).not.toHaveBeenCalled();
  await press("ArrowDown");
  expect(active()).toContain("alpha one");
  await enter();
  expect(mocks.navigate.mock.lastCall?.[0]).toMatchObject({ params: { threadId: "one" } });
});

it("finds unsent replies on the right computer and follows a cleared draft without exposing its text", async () => {
  const chatWithDraft = chat("same", "Import work");
  const other = EnvironmentId.make("second");
  mocks.secondComputer = true;
  mocks.threads = [
    chatWithDraft,
    { ...chatWithDraft, environmentId: other, title: "Other work" },
    subagentChat,
  ];
  const target = { environmentId, threadId: chatWithDraft.id };
  const subagent = { environmentId, threadId: subagentChat.id };
  const drafts = useComposerDraftStore.getState();
  drafts.setPrompt(target, "unsent words");
  drafts.setPrompt(subagent, "another reply");
  try {
    await show();
    await type("HAS:draft");
    const rows = () =>
      [...document.querySelectorAll('[role="option"]')].map((row) => row.textContent).join(" ");
    expect(rows()).toContain("Import work");
    expect(rows()).not.toMatch(/Other work|Read the parser|unsent words/);
    await act(() => drafts.setPrompt(target, "   "));
    expect(rows()).not.toContain("Import work");
    await type("is:subagent has:draft parser");
    expect(rows()).toContain("Read the parser");
    await enter();
    expect(mocks.navigate.mock.lastCall?.[0]).toMatchObject({ params: { threadId: "sub" } });
  } finally {
    await act(() => {
      drafts.clearComposerContent(target);
      drafts.clearComposerContent(subagent);
    });
  }
});

it("finds branch PRs observed in this project and follows the list while filtering", async () => {
  const branchPullRequest = {
    projectId: ProjectId.make("project"),
    repository: "sample/board",
    number: 94,
    url: "https://review.example/sample/board/pull/94",
  };
  mocks.threads = [
    { ...chat("found", "Branch work"), branchPullRequest },
    {
      ...chat("other", "Separate project"),
      branchPullRequest: { ...branchPullRequest, projectId: ProjectId.make("other") },
    },
    { ...chat("none", "No status"), branchPullRequest: { ...branchPullRequest, number: 95 } },
  ];
  function Observation({ state }: { state: "open" | "merged" }) {
    useSharedPullRequestSummary(
      environmentId,
      branchPullRequest,
      {
        ...branchPullRequest,
        provider: SourceControlProviderKind.make("github"),
        title: "Review",
        headBranch: "work",
        baseBranch: "main",
        updatedAt: "2026-12-21T01:00:00.000Z",
        state,
        checksState: "failing",
      },
      1,
    );
    return null;
  }
  const render = (state: "open" | "merged") =>
    act(async () =>
      root.render(
        <AppAtomRegistryProvider>
          <Observation state={state} />
          {palette()}
        </AppAtomRegistryProvider>,
      ),
    );
  const rows = () =>
    [...document.querySelectorAll('[role="option"]')].map((row) => row.textContent);
  await render("open");
  await type("pr:open");
  expect(rows()).toEqual([expect.stringContaining("Branch work")]);
  await type("pr:failing #94");
  expect(rows()).toEqual([expect.stringContaining("Branch work")]);
  const link = {
    host: "review.example",
    repository: branchPullRequest.repository,
    number: 63,
    source: "manual",
    url: "https://review.example/sample/board/pull/63",
    snapshot: { state: "open", checksState: "passing", title: "Other work" },
  };
  mocks.threads = [
    { ...chat("found", "Branch work"), branchPullRequest, pullRequests: [link] },
    {
      ...chat("dismissed", "Removed from stack"),
      branchPullRequest,
      pullRequests: [{ ...link, ...branchPullRequest, source: "stack-dismissed" }],
    },
  ];
  await render("open");
  await type("pr:failing #94");
  expect(rows()).toEqual([expect.stringContaining("Branch work")]);
  await type("pr:failing #63");
  expect(rows()).toEqual([]);
  await type("pr:open #63");
  expect(rows()).toEqual([expect.stringContaining("Branch work")]);
  await type("pr:open #94");
  expect(rows()).toEqual([expect.stringContaining("Branch work")]);
  await type("pr:failing #94");
  expect(rows()).toEqual([expect.stringContaining("Branch work")]);
  await render("merged");
  expect(rows()).toEqual([]);
  await type("pr:merged");
  expect(rows()).toEqual([expect.stringContaining("Branch work")]);
  await enter();
  expect(mocks.navigate.mock.lastCall?.[0]).toMatchObject({ params: { threadId: "found" } });
});

it("filters current PR snapshots, including stacks, and follows changing checks", async () => {
  const link = (number: number, state: string, checksState = "passing") => ({
    source: "manual",
    repository: "sample/board",
    url: `https://review.example/sample/board/pull/${number}`,
    number,
    snapshot: { state, checksState, title: `Revision ${number}` },
  });
  const red = link(42, "open", "failing");
  const stack = { ...chat("stack", "Fix the build"), pullRequests: [link(41, "merged"), red] };
  mocks.threads = [
    stack,
    { ...chat("draft", "Pending"), pullRequests: [link(43, "open", "pending")] },
    { ...chat("closed", "Abandoned"), pullRequests: [link(44, "closed", "failing")] },
    { ...chat("unknown", "Unsynced"), pullRequests: [{ ...red, snapshot: null }] },
    { ...chat("removed", "Dismissed"), pullRequests: [{ ...red, source: "stack-dismissed" }] },
    { ...subagentChat, pullRequests: [red] },
    chat("literal", "pr:opened"),
  ];
  const rows = () =>
    [...document.querySelectorAll('[role="option"]')].map((row) => row.textContent);
  await show();
  await type("PR:FAILING");
  expect(rows()).toEqual([expect.stringContaining("Fix the build")]);
  await type("pr:open");
  expect(rows()).toHaveLength(2);
  expect(rows().join(" ")).toMatch(/Pending/);
  await type("pr:merged #41");
  expect(rows()).toEqual([expect.stringContaining("Fix the build")]);
  await type("pr:merged #42");
  expect(rows()).toEqual([]);
  await type("pr:opened");
  expect(rows().join(" ")).toContain("pr:opened");
  await type("pr:failing");
  mocks.threads = [{ ...stack, pullRequests: [link(42, "open")] }, ...mocks.threads.slice(1)];
  await show();
  expect(rows()).toEqual([]);
  await type("is:subagent pr:failing parser");
  expect(rows()).toEqual([expect.stringContaining("Read the parser")]);
  await enter();
  expect(mocks.navigate.mock.lastCall?.[0]).toMatchObject({ params: { threadId: "sub" } });
});

it("offers the last chat filter again without retaining search words or stale results", async () => {
  mocks.threads = [
    { ...chat("old", "Review names"), notificationsMuted: true },
    chat("other", "Other chat"),
  ];
  await show();
  await type("IS:muted names");
  await enter();
  expect(mocks.navigate.mock.lastCall?.[0]).toMatchObject({ params: { threadId: "old" } });
  mocks.threads = [
    chat("old", "Review names"),
    { ...chat("new", "Next chat"), notificationsMuted: true },
  ];
  await show(2);
  expect(field().value).toBe("");
  await click("Reuse filter is:muted");
  expect(field().value).toBe("is:muted ");
  expect(document.activeElement).toBe(field());
  await enter();
  expect(mocks.navigate.mock.lastCall?.[0]).toMatchObject({ params: { threadId: "new" } });
  await show(3);
  await type("Review names");
  await enter();
  await show(4);
  expect(document.querySelector('[aria-label^="Reuse filter"]')).toBeNull();
});

it("reuses both filters for subagents and leaves the query ready for new words", async () => {
  mocks.threads = [{ ...subagentChat, notificationsMuted: true }];
  await show();
  await type("is:subagent  IS:muted parser");
  await enter();
  await show(2);
  await click("Reuse filter is:subagent is:muted");
  expect(field().value).toBe("is:subagent is:muted ");
  expect(field().selectionStart).toBe(field().value.length);
});

it("distinguishes muted chats and chats with pinned messages", async () => {
  mocks.threads = [
    { ...chat("silent", "Quiet"), notificationsMuted: true },
    { ...chat("saved", "Decisions"), pinnedMessages: [{ messageId: "answer" }] },
    { ...chat("pin", "Pinned chat"), pinnedAt: "2026-01-02T00:00:00.000Z", pinnedMessages: [] },
  ];
  await show();
  await type("is:muted");
  const rows = () =>
    [...document.querySelectorAll('[role="option"]')].map((row) => row.textContent).join(" ");
  expect(rows()).toContain("Quiet");
  expect(rows()).not.toContain("Decisions");
  await type("has:pins");
  expect(rows()).toContain("Decisions");
  expect(rows()).not.toMatch(/Quiet|Pinned chat/);
});

it("keeps unchanged results while typing and opens them with the latest search", async () => {
  const titles = vi.fn(() => "Read the report");
  const report: CommandPaletteActionItem = {
    kind: "action",
    value: "report",
    get title() {
      return titles();
    },
    icon: null,
    searchTerms: ["report"],
    run: async () => {},
  };
  const highlight = Atom.make<string | null>(null);
  const listRef = { current: null };
  const keybindings = [] as const;
  const opened: string[] = [];
  const draw = (query: string) => {
    const { rows, itemValues } = buildCommandPaletteRows([
      {
        label: "Chats",
        value: "chats",
        items: [
          report,
          {
            kind: "action",
            title: "Result for " + query,
            value: "other",
            icon: null,
            searchTerms: [query],
            run: report.run,
          },
        ],
      },
    ]);
    return act(async () =>
      root.render(
        <Command virtualized items={itemValues}>
          <CommandPaletteVirtualizedResults
            rows={rows}
            highlight={highlight}
            keybindings={keybindings}
            isActionsOnly={false}
            listRef={listRef}
            onExecuteItem={(item) => opened.push(query + "/" + item.value)}
          />
        </Command>,
      ),
    );
  };
  await draw("rep");
  expect(titles).toHaveBeenCalled();
  titles.mockClear();
  await draw("repo");
  expect(document.body.textContent).toContain("Result for repo");
  expect(titles).not.toHaveBeenCalled();
  await click("Read the report");
  expect(opened).toEqual(["repo/report"]);
});

it("finds a pinned reply across computers and follows its exact message, even with duplicate IDs", async () => {
  mocks.secondComputer = true;
  const pin = (messageId: string, preview: string, day: number) => ({
    messageId,
    preview,
    pinnedAt: `2026-01-0${day}T12:00:00.000Z`,
  });
  const shared = chat("same", "Receipt");
  const other = {
    ...shared,
    environmentId: "second",
    title: "Packing",
    lineage: { relationshipToParent: "subagent" },
    pinnedMessages: [pin("old", "The **cargo** is ready.", 1), pin("new", "Released at noon", 3)],
  };
  mocks.threads = [
    { ...shared, pinnedMessages: [pin("old", "Invoice ready", 2)] },
    other,
    {
      ...chat("gone", "Deleted"),
      deletedAt: shared.updatedAt,
      pinnedMessages: other.pinnedMessages,
    },
    { ...chat("away", "Offline"), environmentId: "away", pinnedMessages: other.pinnedMessages },
  ];
  const rows = () =>
    Array.from(document.querySelectorAll('[role="option"]'), (el) => el.textContent);
  try {
    await show();
    await click("Pinned messages");
    expect(rows()).toHaveLength(3);
    expect(rows()[0]).toContain("Released at noon");
    expect(rows()[1]).toContain("Invoice ready");
    expect(rows()[2]).toContain("cargo is ready");
    await type("second ready pack");
    expect(rows()).toHaveLength(1);
    await enter();
    expect(mocks.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { environmentId: "second", threadId: "same" },
      }),
    );
    expect(appAtomRegistry.get(pendingThreadSearchJumpAtom)).toMatchObject({
      environmentId: "second",
      threadId: "same",
      messageId: "old",
    });
    await show(2);
    await click("Pinned messages");
    mocks.privacy = true;
    await show(2);
    expect(rows().join(" ")).not.toMatch(/cargo|Invoice|Receipt|Packing|Second computer|Released/);
    for (const term of ["cargo", "Packing", "Second"]) {
      await type(term);
      expect(rows()).toEqual([]);
    }
    await type(privacyLabel(true, "Computer", "second", ""));
    expect(rows()).toHaveLength(2);
    expect(new Set(rows()).size).toBe(2);
    mocks.threads = [{ ...other, pinnedMessages: other.pinnedMessages.slice(1) }];
    await show(2);
    expect(rows()).toHaveLength(1);
    await enter();
    expect(appAtomRegistry.get(pendingThreadSearchJumpAtom)).toMatchObject({
      environmentId: "second",
      threadId: "same",
      messageId: "new",
    });
  } finally {
    appAtomRegistry.set(pendingThreadSearchJumpAtom, null);
  }
});

it("adds archived pins only on demand, retries an unavailable archive and drops removed selections", async () => {
  const { source } = makeThreadFixture({
    environmentId,
    title: "Past deliveries",
    archivedAt: "2026-01-11T12:00:00.000Z",
  });
  const saved = {
    ...source,
    pinnedMessages: [
      {
        messageId: MessageId.make("early"),
        pinnedAt: source.updatedAt,
        preview: "/folder/receipt",
      },
    ],
  };
  const retry = vi.fn();
  type State = ReturnType<typeof archive.useArchivedThreadSnapshots>;
  let data: State = {
    snapshots: [],
    isLoading: true,
    failedEnvironmentIds: [],
    error: null,
    refresh: retry,
  };
  using requests = vi.spyOn(archive, "useArchivedThreadSnapshots").mockImplementation(() => data);
  try {
    await show();
    expect(requests.mock.calls.every(([ids]) => ids.length === 0)).toBe(true);
    await click("Pinned messages");
    expect(requests).toHaveBeenLastCalledWith([environmentId]);
    expect(document.body.textContent).toContain("Looking for pinned messages");
    data = {
      ...data,
      isLoading: false,
      failedEnvironmentIds: [environmentId],
      error: "Hidden error",
    };
    await show();
    expect(document.body.textContent).not.toContain("Hidden error");
    await click("Try again");
    expect(retry).toHaveBeenCalledOnce();
    data = {
      ...data,
      failedEnvironmentIds: [],
      error: null,
      snapshots: [
        {
          environmentId,
          snapshot: { schemaVersion: 1, snapshotSequence: 8, projects: [], threads: [saved] },
        },
      ],
    };
    mocks.threads = [
      {
        ...chat("today", "Today"),
        pinnedMessages: [
          {
            messageId: "later",
            pinnedAt: "2026-01-10T10:00:00.000Z",
            preview: "Ready this morning",
          },
        ],
      },
    ];
    await show();
    expect(document.body.textContent).toContain("Archived");
    await type("/folder");
    expect(document.body.textContent).toContain("Past deliveries");
    await enter();
    expect(appAtomRegistry.get(pendingThreadSearchJumpAtom)).toMatchObject({
      threadId: source.id,
      messageId: "early",
    });
    await show(2);
    await click("Pinned messages");
    await press("ArrowDown");
    const selected = document.querySelector('[role="option"][data-active]')?.textContent;
    expect(selected).toBeTruthy();
    if (selected?.includes("Past deliveries")) data = { ...data, snapshots: [] };
    else mocks.threads = [];
    await show(2);
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(1);
    await enter();
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
  } finally {
    appAtomRegistry.set(pendingThreadSearchJumpAtom, null);
  }
});

it("shows a previewless pin again after its computer reconnects and explains a genuinely empty list", async () => {
  using _emptyArchive = vi.spyOn(archive, "useArchivedThreadSnapshots").mockReturnValue({
    snapshots: [],
    isLoading: false,
    failedEnvironmentIds: [],
    error: null,
    refresh: vi.fn(),
  });
  mocks.secondOffline = true;
  mocks.threads = [
    {
      ...chat("previous", "Old version"),
      environmentId: "second",
      pinnedMessages: [{ messageId: "old", pinnedAt: "2026-01-02T00:00:00.000Z" }],
    },
  ];
  await show();
  await click("Pinned messages");
  expect(document.body.textContent).toContain("Only connected computers");
  expect(document.body.textContent).not.toContain("Old version");
  mocks.secondComputer = true;
  mocks.secondOffline = false;
  await show();
  expect(document.body.textContent).toContain("Pinned message 1");
  expect(document.body.textContent).toContain("Old version");
  expect(document.body.textContent).not.toContain("Only connected computers");
  mocks.threads = [];
  await show();
  expect(document.body.textContent).toContain("Choose Pin message");
});

it("lists a pin once when a fork took it along, and under the fork once its chat is gone", async () => {
  using _emptyArchive = vi.spyOn(archive, "useArchivedThreadSnapshots").mockReturnValue({
    snapshots: [],
    isLoading: false,
    failedEnvironmentIds: [],
    error: null,
    refresh: vi.fn(),
  });
  const pin = { messageId: "plan", preview: "Ship it", pinnedAt: "2026-01-02T00:00:00.000Z" };
  const original = { ...chat("first", "First plan"), pinnedMessages: [pin] };
  const fork = {
    ...chat("fork", "Second plan"),
    createdAt: "2026-01-03T00:00:00.000Z",
    pinnedMessages: [pin, { ...pin, messageId: "own", preview: "Or wait", pinnedAt: "2026-01-04" }],
  };
  const rows = () =>
    Array.from(document.querySelectorAll('[role="option"]'), (el) => el.textContent);
  mocks.threads = [fork, original];
  await show();
  await click("Pinned messages");
  expect(rows()).toHaveLength(2);
  expect(rows()[0]).toContain("Or wait");
  expect(rows()[1]).toContain("First plan");
  mocks.threads = [fork];
  await show();
  expect(rows()).toHaveLength(2);
  expect(rows()[1]).toContain("Second plan");
});

it.each(["create", "cloneRepository", "startProjectClone"])(
  "keeps the folder and warns once after unanswered %s",
  async (action) => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("notice");
    const request = vi.fn(async () => AsyncResult.failure(Cause.interrupt()));
    mocks.commands[action] = request;
    mocks.trackedClone = action !== "cloneRepository";
    try {
      await show();
      if (action === "create") {
        await openLocalFolder();
      } else {
        await click("Add project");
        await click("Git URL");
        await type("https://example.com/owner/repo.git");
        await enter();
      }
      await type("~/code/repo");
      await enter();
      expect(request).toHaveBeenCalledTimes(1);
      expect(field().value).toBe("~/code/repo");
      expect(add).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "warning",
          description: expect.stringMatching(/check.*(project|folder)/i),
        }),
      );
    } finally {
      add.mockRestore();
    }
  },
);

it("retries adding the same folder with its first project and command IDs", async () => {
  const create = vi.fn(async (_request: { input: { projectId: string; commandId: string } }) =>
    AsyncResult.failure(Cause.interrupt()),
  );
  mocks.commands.create = create;
  await show();
  await openLocalFolder();
  await type("~/code/retry");
  await enter();
  await enter();
  expect(create).toHaveBeenCalledTimes(2);
  expect(create.mock.calls[1]![0].input).toEqual(create.mock.calls[0]![0].input);
  expect(create.mock.calls[0]![0].input.commandId).toBeTypeOf("string");
});

it("adds a folder anew when the unanswered first try had been added and removed since", async () => {
  const made = { deletedAt: null };
  const create = vi
    .fn(async (_request: { input: { projectId: string } }): Promise<unknown> => undefined)
    .mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()))
    // The computer knows the request again and answers with what became of it.
    .mockResolvedValueOnce(AsyncResult.success({ deletedAt: "2027-01-01T12:00:00.000Z" }))
    .mockResolvedValue(AsyncResult.success(made));
  mocks.commands.create = create;
  await show();
  await openLocalFolder();
  await type("~/code/again");
  await enter();
  await enter();
  const ids = create.mock.calls.map(([{ input }]) => input.projectId);
  expect(ids).toHaveLength(3);
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
  expect(mocks.newThread).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: ids[2] }));
});
