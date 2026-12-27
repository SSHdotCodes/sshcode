// @vitest-environment jsdom

import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const environmentId = EnvironmentId.make("computer");
const mocks = vi.hoisted(() => ({
  navigate: vi.fn(async (_target: unknown) => {}),
  threads: [] as unknown[],
  projects: [] as unknown[],
  activeThread: null as unknown,
  privacy: false,
  leadingStatus: vi.fn((_props: { thread: { id: string } }) => null),
  commands: {} as Record<string, (request: never) => Promise<unknown>>,
  setOpen: vi.fn(),
  focusAtEnd: vi.fn(),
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
  ThreadCommandSubtitle: () => "A chat",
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
        capabilities: { projectCloneTracking: true },
      },
      settings: { addProjectBaseDirectory: "~/code" },
      providers: [],
    },
  };
  const environments = [environment];
  return {
    ...(await original<object>()),
    useEnvironments: () => ({ environments }),
    usePrimaryEnvironmentId: () => "computer",
  };
});
vi.mock("../state/filesystem", () => ({
  filesystemEnvironment: { browse: () => "browse" },
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("../state/query", () => {
  const answers: Record<string, unknown> = {
    browse: { parentPath: "/Users/me/code", entries: [] },
    discovery: {
      sourceControlProviders: [
        { kind: "github", label: "GitHub", status: "available", auth: { status: "authenticated" } },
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

import type { SearchOverlayMode } from "./CommandPalette.logic";
import { CommandPaletteDialog } from "./CommandPalette";
import { CommandDialog } from "./ui/command";

let root: Root;
let container: HTMLDivElement;

const show = (opening = 1, open = true, returnFocusTarget: Element | null = null) =>
  act(async () =>
    root.render(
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
      </CommandDialog>,
    ),
  );
const field = () => document.querySelector<HTMLInputElement>("[data-command-palette] input")!;
const put = (text: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), text);
  field().dispatchEvent(new Event("input", { bubbles: true }));
};
const type = (text: string) => act(async () => put(text));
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
  mocks.privacy = false;
  mocks.commands = {};
  mocks.navigate.mockClear();
  mocks.setOpen.mockClear();
  mocks.newThread.mockClear();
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

it("hides chat and project names everywhere while the screen is recorded", async () => {
  mocks.privacy = true;
  mocks.projects = [project];
  mocks.activeThread = chat("lead", "Fix the parser");
  mocks.threads = [mocks.activeThread, chat("other", "Salary letter")];
  await show();
  const shown = () => document.querySelector("[data-command-palette]")!.textContent;
  expect(shown()).toContain("New chat in this project");
  expect(shown()).not.toMatch(/Harbor|Salary letter|parser/);
  await click("Open beside");
  expect(shown()).not.toMatch(/Harbor|Salary letter/);
  expect(shown()).toContain(privacyLabel(true, "Chat", "other", ""));
});

it("keeps the highlight on a chat while others move past it", async () => {
  const chats = ["one", "two", "three"].map((id, index) => ({
    ...chat(id, `alpha ${id}`),
    updatedAt: `2026-01-0${5 - index}T00:00:00.000Z`,
  }));
  const press = (key: string) =>
    act(async () => {
      field().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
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
