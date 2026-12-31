import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type AuthEnvironmentScope,
  type EditorId,
  type ThreadLinkedPullRequest,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { cloneElement, type ReactElement, type ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  allowed: true,
  listeners: new Set<() => void>(),
  openEditor: vi.fn(),
  updateMetadata: vi.fn(),
  search: vi.fn(),
  choose: vi.fn(),
  openFile: vi.fn(),
  openExternal: vi.fn(),
  copy: vi.fn(),
  toast: vi.fn(),
  linkedPullRequest: null as ThreadLinkedPullRequest | null,
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => serverConfig }));
vi.mock("../hooks/useTheme", () => ({ useResolvedTheme: () => "dark" }));
vi.mock("../hooks/useFileMetadata", () => ({ useFileMetadata: () => undefined }));
vi.mock("../hooks/useSettings", () => ({
  useClientSettingsHydrated: () => true,
  getClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  useClientSettings: (select?: (value: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select ? select(DEFAULT_CLIENT_SETTINGS) : DEFAULT_CLIENT_SETTINGS,
}));
vi.mock("./ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render, children }: { render: ReactElement; children?: ReactNode }) =>
    children === undefined ? render : cloneElement(render, undefined, children),
  TooltipPopup: () => null,
}));
vi.mock("./chat/PierreEntryIcon", () => ({ PierreEntryIcon: () => null }));
vi.mock("./ui/toast", () => ({
  toastManager: { add: state.toast },
  stackedThreadToast: (value: unknown) => value,
}));
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.search }));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: string) =>
    command === "updateMetadata" ? state.updateMetadata : state.openEditor,
}));
vi.mock("../state/session", async () => {
  const { useSyncExternalStore } = await import("react");
  const readEnvironmentScope = (id: EnvironmentId | null, scope: AuthEnvironmentScope) =>
    id !== null &&
    (scope !== AuthOrchestrationOperateScope || id !== threadRef.environmentId || state.allowed);
  return {
    // Asset atoms read these at module scope; the markdown tests only exercise
    // the task grant.
    environmentSession: {
      sessionStateAtom: () => ({}),
      preparedConnectionValueAtom: () => ({}),
    },
    readEnvironmentScope,
    useEnvironmentScope: (id: EnvironmentId | null, scope: AuthEnvironmentScope) =>
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
        () => readEnvironmentScope(id, scope),
      ),
    usePreparedConnection: () => ({ _tag: "None" }),
  };
});
vi.mock("../state/server", () => ({
  serverEnvironment: { configValueAtom: () => "config" },
}));
vi.mock("../state/threads", () => ({
  threadEnvironment: { updateMetadata: "updateMetadata" },
}));
vi.mock("../state/entities", () => ({
  readEnvironmentSupportsServerBrowser: () => false,
  readServerConfigs: () => new Map([[threadRef.environmentId, serverConfig]]),
  useServerConfigs: () => new Map([[threadRef.environmentId, serverConfig]]),
  readThreadShell: () => ({ linkedPullRequest: state.linkedPullRequest }),
  readProjects: () => [{ id: linkedPullRequest.projectId, environmentId: threadRef.environmentId }],
  useProjects: () => [{ id: linkedPullRequest.projectId, environmentId: threadRef.environmentId }],
}));
vi.mock("../rightPanelStore", () => ({
  useRightPanelStore: { getState: () => ({ openFile: state.openFile }) },
}));
const LOCAL = { mode: "local-exec" };
const NO_EDITORS: ReadonlyArray<string> = [];
vi.mock("../remoteOpen", () => ({
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }),
  useRemoteOpenState: () => LOCAL,
  useRemoteCapableEditors: () => NO_EDITORS,
}));
vi.mock("../hooks/useLocalStorage", () => ({
  useLocalStorage: () => ["vscode", vi.fn()],
  getLocalStorageItem: () => "vscode",
  setLocalStorageItem: vi.fn(),
}));
vi.mock("../hooks/useCopyToClipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../hooks/useCopyToClipboard")>()),
  writeTextToClipboard: state.copy,
  useCopyToClipboard: () => ({ copyToClipboard: state.copy, isCopied: false }),
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: state.choose },
    shell: { openExternal: state.openExternal },
  }),
}));
vi.mock("~/lib/openPullRequestLink", () => ({
  resolvePullRequestPreviewTarget: () => null,
  findProjectForChangeRequest: (projects: readonly { id: ProjectId }[]) => projects[0],
  matchesLinkedPullRequestUrl: (candidate: ThreadLinkedPullRequest, href: string) =>
    candidate.url === href,
  parseChangeRequestUrl: (href: string) =>
    href === linkedPullRequest.url
      ? {
          host: "github.com",
          repository: linkedPullRequest.repository,
          number: linkedPullRequest.number,
        }
      : null,
  useOpenChangeRequestLink: () => vi.fn(),
}));

import ChatMarkdown from "./ChatMarkdown";

const threadRef = {
  environmentId: EnvironmentId.make("selected"),
  threadId: ThreadId.make("thread"),
};
const linkedPullRequest: ThreadLinkedPullRequest = {
  projectId: ProjectId.make("project"),
  repository: "example/repo",
  number: 42,
  url: "https://github.com/example/repo/pull/42",
};
const serverConfig = {
  availableEditors: ["vscode", "file-manager"] as readonly EditorId[],
  shellRevealInFileManager: true,
  shellRevealInFileManagerKind: "xdg-open",
  environment: { platform: { os: "linux" }, capabilities: { threadPullRequestLinking: true } },
};
let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  state.allowed = true;
  state.listeners.clear();
  state.linkedPullRequest = null;
  state.openEditor.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.updateMetadata.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.search.mockReset().mockResolvedValue(AsyncResult.success({ entries: [] }));
  state.choose.mockReset().mockResolvedValue(null);
  state.openFile.mockReset();
  state.openExternal.mockReset().mockResolvedValue(undefined);
  state.copy.mockReset().mockResolvedValue(undefined);
  state.toast.mockReset();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", {});
  vi.stubGlobal("navigator", { platform: "MacIntel", clipboard: { writeText: state.copy } });
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

async function renderMarkdown(text: string, plainValues = false) {
  await act(async () => {
    renderer = create(
      <ChatMarkdown cwd="/work" threadRef={threadRef} text={text} plainValues={plainValues} />,
    );
  });
}

function menuEvent() {
  return { preventDefault: vi.fn(), stopPropagation: vi.fn(), clientX: 10, clientY: 10 };
}

function anchor() {
  return renderer!.root.findByType("a");
}

async function openContextMenu() {
  await act(async () => anchor().props.onContextMenu(menuEvent()));
}

function offeredActions() {
  return state.choose.mock.lastCall![0].map((item: { id: string }) => item.id);
}

it("opens a file's actions at the focused path with Shift+F10 or the Menu key", async () => {
  await renderMarkdown("Check src/almond.ts:12-18 here.", true);
  const key = async (key: string, shiftKey = false) => {
    await act(async () =>
      anchor().props.onKeyDown?.({
        key,
        shiftKey,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        currentTarget: { getBoundingClientRect: () => ({ left: 24, bottom: 98 }) },
      }),
    );
  };
  await key("F10");
  await key("Enter");
  expect(state.choose).not.toHaveBeenCalled();
  state.choose.mockResolvedValue("copy-full");
  await key("F10", true);
  expect(state.choose).toHaveBeenCalledWith(expect.any(Array), { x: 24, y: 98 });
  expect(state.copy).toHaveBeenCalledWith("/work/src/almond.ts:12", "path");
  await key("ContextMenu");
  expect(state.choose).toHaveBeenCalledTimes(2);
  expect(state.openFile).not.toHaveBeenCalled();
});

it.each([
  ["Check src/almond.ts:12-18 here.", "src/almond.ts:12"],
  ["[Readme](/work/docs/readme.md:3:7)", "docs/readme.md:3:7"],
  ["[Notes](work/notes.md)", "work/notes.md"],
])("copies a path usable from the workspace for %s", async (text, expected) => {
  await renderMarkdown(text, true);
  state.choose.mockResolvedValueOnce("copy-relative").mockResolvedValueOnce("copy-full");
  await openContextMenu();
  await openContextMenu();
  expect(state.copy.mock.calls).toEqual([
    [expected, "path"],
    [`/work/${expected}`, "path"],
  ]);
});

it.each(["copy-full", "copy-relative"])(
  "keeps the original path for %s and hides it in notices during recording",
  async (action) => {
    await renderMarkdown("Read src/almond.ts:12-18 here.", true);
    state.choose.mockResolvedValue(action);
    await openContextMenu();
    const copied = state.copy.mock.lastCall![0];
    expect(copied).toContain("src/almond.ts:12");
    const notice = state.toast.mock.lastCall![0];
    const hidden = { ...notice, ...notice.data?.whenNamesHidden };
    expect(notice.description).toBe(copied);
    expect(hidden.description).toBe(privacyLabel(true, "File", "/work/src/almond.ts", ""));

    vi.spyOn(console, "error").mockImplementation(() => {});
    state.copy.mockRejectedValueOnce(new Error(`Cannot copy ${copied}`));
    await openContextMenu();
    const error = state.toast.mock.lastCall![0];
    expect(error.description).toContain(copied);
    expect({ ...error, ...error.data?.whenNamesHidden }.description).not.toContain("almond");
  },
);

it("removes host actions after revocation while keeping file preview and copying", async () => {
  await renderMarkdown("[Readme](docs/readme.md)");
  await openContextMenu();
  expect(offeredActions()).toEqual(["open", "reveal", "copy-relative", "copy-full"]);
  await act(async () => {
    state.allowed = false;
    for (const listener of state.listeners) listener();
  });
  state.choose.mockResolvedValue("copy-full");
  await openContextMenu();
  expect(offeredActions()).toEqual(["copy-relative", "copy-full"]);
  expect(state.copy).toHaveBeenCalledWith("/work/docs/readme.md", "path");
  await act(async () => anchor().props.onClick(menuEvent()));
  expect(state.openFile).toHaveBeenCalledWith(threadRef, "docs/readme.md", undefined);
  expect(state.openEditor).not.toHaveBeenCalled();
});

it("opens the file an agent named from inside its package, and one that exists as written", async () => {
  const files = ["packages/server/src/cloud/http.ts", "docs/readme.md"];
  state.search.mockImplementation(async ({ input }) =>
    AsyncResult.success(
      input.path === undefined
        ? { entries: files.map((path) => ({ path, kind: "file" })) }
        : files.some((path) => input.path === `/work/${path}`)
          ? { kind: "file" }
          : null,
    ),
  );
  await renderMarkdown("[http.ts](cloud/http.ts:42)");
  await act(async () => anchor().props.onClick(menuEvent()));
  expect(state.openFile).toHaveBeenLastCalledWith(threadRef, files[0], 42);
  state.choose.mockResolvedValue("open");
  await openContextMenu();
  expect(state.openEditor).toHaveBeenLastCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ cwd: `/work/${files[0]}:42` }) }),
  );

  state.search.mockClear();
  await renderMarkdown("[Readme](docs/readme.md)");
  await act(async () => anchor().props.onClick(menuEvent()));
  expect(state.openFile).toHaveBeenLastCalledWith(threadRef, files[1], undefined);
  // Nothing is searched for a link that is right.
  expect(state.search).toHaveBeenCalledOnce();
  await renderMarkdown("[Install](docs/readme.md#6-%E8%AE%BE%E7%BD%AE)");
  await act(async () => anchor().props.onClick(menuEvent()));
  expect(state.openFile).toHaveBeenLastCalledWith(threadRef, files[1], "6-设置");
});

it("opens a file link as written while its computer is reconnecting and gives no answer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    state.search.mockReturnValue(new Promise(() => undefined));
    await renderMarkdown("[http.ts](cloud/http.ts:42)");
    await act(async () => anchor().props.onClick(menuEvent()));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(state.openFile).toHaveBeenLastCalledWith(threadRef, "cloud/http.ts", 42);
  } finally {
    vi.useRealTimers();
  }
});

it("does not launch an editor after revocation during a native context menu", async () => {
  let choose: (action: string) => void = () => {
    throw new Error("Menu not opened");
  };
  state.choose.mockImplementationOnce(
    () =>
      new Promise<string>((resolve) => {
        choose = resolve;
      }),
  );
  await renderMarkdown("[Readme](docs/readme.md)");
  await openContextMenu();
  expect(offeredActions()).toContain("open");
  await act(async () => {
    state.allowed = false;
    choose("open");
  });
  expect(state.openEditor).not.toHaveBeenCalled();
});

it("says once that a file could not open, whether the editor fails or throws", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  state.openEditor.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("Editor exited"))),
  );
  state.choose.mockResolvedValue("open");
  await renderMarkdown("[Readme](docs/readme.md)");
  await openContextMenu();
  expect(state.toast).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "error",
      title: "Could not open file",
      description: "Editor exited",
    }),
  );

  state.openEditor.mockRejectedValueOnce(new Error("Bridge closed"));
  await openContextMenu();
  expect(state.toast).toHaveBeenCalledTimes(2);
  expect(state.toast).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: "Could not open file", description: "Bridge closed" }),
  );
});

it("hides file names in editor errors during recording", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const failure = new Error("Could not open /work/src/almond.ts");
  state.openEditor
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(failure)))
    .mockRejectedValueOnce(failure);
  state.choose.mockResolvedValue("open");
  await renderMarkdown("Check src/almond.ts:12-18 here.", true);
  await openContextMenu();
  await openContextMenu();
  expect(state.toast).toHaveBeenCalledTimes(2);
  for (const [notice] of state.toast.mock.calls) {
    expect(notice.description).toContain("almond");
    expect({ ...notice, ...notice.data?.whenNamesHidden }.description).not.toContain("almond");
  }
});

it("does not reveal a file after revocation during its workspace lookup", async () => {
  let finishLookup: () => void = () => {
    throw new Error("Lookup not started");
  };
  state.search.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishLookup = () => resolve(AsyncResult.success({ entries: [] }));
      }),
  );
  state.choose.mockResolvedValue("reveal");
  await renderMarkdown("[Readme](readme.md)");
  await openContextMenu();
  expect(state.search).toHaveBeenCalledOnce();
  await act(async () => {
    state.allowed = false;
    finishLookup();
  });
  expect(state.openEditor).not.toHaveBeenCalled();
});

it.each([false, true])(
  "keeps PR links usable without offering metadata edits (linked=%s)",
  async (linked) => {
    state.allowed = false;
    state.linkedPullRequest = linked ? linkedPullRequest : null;
    state.choose.mockResolvedValue("open-external");
    await renderMarkdown(`[Review](${linkedPullRequest.url})`);
    await openContextMenu();
    expect(offeredActions()).toEqual(["open-external", "copy-link"]);
    expect(state.openExternal).toHaveBeenCalledWith(linkedPullRequest.url);
    expect(state.updateMetadata).not.toHaveBeenCalled();
  },
);

it.each(["link-to-thread", "unlink-from-thread"])(
  "rechecks %s after a native context menu returns",
  async (action) => {
    state.linkedPullRequest = action === "unlink-from-thread" ? linkedPullRequest : null;
    let choose: (action: string) => void = () => {
      throw new Error("Menu not opened");
    };
    state.choose.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          choose = resolve;
        }),
    );
    await renderMarkdown(`[Review](${linkedPullRequest.url})`);
    await openContextMenu();
    expect(offeredActions()).toContain(action);
    await act(async () => {
      state.allowed = false;
      choose(action);
    });
    expect(state.updateMetadata).not.toHaveBeenCalled();

    await act(async () => {
      state.allowed = true;
      for (const listener of state.listeners) listener();
    });
    state.choose.mockResolvedValue(action);
    await openContextMenu();
    expect(state.updateMetadata).toHaveBeenCalledExactlyOnceWith({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        linkedPullRequest: action === "link-to-thread" ? linkedPullRequest : null,
      },
    });
  },
);
