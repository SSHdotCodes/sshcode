import {
  AuthFilesystemReadScope,
  EnvironmentId,
  TerminalSessionLookupError,
  ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import {
  applyTerminalAttachStreamEvent,
  combineTerminalSessionState,
  EMPTY_TERMINAL_SESSION_STATE,
  nextTerminalAttachSeedState,
  type TerminalSessionState,
} from "@t3tools/client-runtime/state/terminal";
import { AsyncResult } from "effect/reactivity";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import * as Cause from "effect/Cause";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  createSurface: vi.fn(),
  openEditor: vi.fn(),
  canRead: true,
  notice: vi.fn(),
  menu: vi.fn(),
  download: vi.fn(),
  add: vi.fn(),
  allowed: true,
  resize: vi.fn(),
  write: vi.fn(),
  close: vi.fn(),
  input: { readOnly: false },
  session: null as unknown,
}));

vi.mock("../env", async (original) => ({ ...(await original<object>()), isElectron: true }));
vi.mock("~/components/ui/toast", () => ({
  toastManager: { add: state.notice },
  stackedThreadToast: (options: unknown) => options,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({
    saveFiles: true,
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 8192 } } },
  }),
}));
vi.mock("../hooks/useSettings", () => ({
  getClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select(DEFAULT_CLIENT_SETTINGS),
}));
vi.mock("../editorPreferences", async (original) => ({
  ...(await original<object>()),
  useOpenInPreferredEditor: () => state.openEditor,
}));
vi.mock("../localApi", () => ({ readLocalApi: () => ({ contextMenu: { show: state.menu } }) }));
vi.mock("../lib/environmentDownload", () => ({ downloadBlob: state.download }));
vi.mock("../state/server", () => ({ serverEnvironment: { configValueAtom: () => "config" } }));
vi.mock("../state/preview", () => ({ previewEnvironment: { open: "open" } }));
vi.mock("../state/terminal", () => ({ terminalEnvironment: { resize: "resize", write: "write" } }));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => async (request: { input: unknown }) => {
    if (command === "resize") state.resize(request.input);
    if (command === "write") return (await state.write(request.input)) ?? AsyncResult.success(1);
    return AsyncResult.success(undefined);
  },
}));
vi.mock("../state/terminalSessions", () => ({ useAttachedTerminalSession: () => state.session }));
vi.mock("~/terminal/ghostty/surface", () => ({
  GhosttyTerminalSurface: { create: state.createSurface },
}));
vi.mock("../state/session", () => ({
  readEnvironmentScope: (_id: EnvironmentId, scope: string) =>
    state.allowed && (scope !== AuthFilesystemReadScope || state.canRead),
  useEnvironmentScope: () => true,
}));
vi.mock("~/lib/selectionActions", () => ({
  observeSelectionActions: () => ({ pending: false, cancel: () => {}, dispose: () => {} }),
  resolveSelectionActionPosition: () => ({ x: 0, y: 0 }),
}));

import { TerminalViewport } from "./ThreadTerminalDrawer";
import { PreferredEditorUnavailableError, RemoteEditorOpenError } from "../editorPreferences";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";

const threadRef = {
  environmentId: EnvironmentId.make("computer"),
  threadId: ThreadId.make("chat"),
};
let renderer: ReactTestRenderer | undefined;
let shown = "";
let delayFirstFit = false;

const show = async (session: TerminalSessionState, target = threadRef) => {
  state.session = session;
  const element = (
    <TerminalViewport
      advancedTypography={false}
      threadRef={target}
      threadId={target.threadId}
      terminalId="term-1"
      terminalLabel="Terminal 1"
      cwd="/repo"
      workspaceRoot="/repo"
      onSessionExited={state.close}
      onAddTerminalContext={state.add}
      focusRequestId={0}
      autoFocus={false}
      visible={true}
      resizeEpoch={0}
      drawerHeight={200}
      keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
    />
  );
  await act(async () => {
    if (renderer) renderer.update(element);
    else {
      renderer = create(element, {
        createNodeMock: () => ({ closest: () => null, contains: () => false }),
      });
    }
  });
};

beforeEach(() => {
  shown = "";
  state.allowed = true;
  state.openEditor.mockReset().mockResolvedValue(AsyncResult.success("vscode"));
  state.canRead = true;
  state.notice.mockReset();
  useRightPanelStore.setState({ byThreadKey: {} });
  state.add.mockReset();
  state.menu.mockReset();
  state.download.mockReset();
  delayFirstFit = false;
  state.resize.mockReset();
  state.close.mockReset();
  state.write.mockReset();
  state.input.readOnly = false;
  state.createSurface.mockReset().mockImplementation(async (_mount, options) => {
    if (delayFirstFit) window.setTimeout(() => options.onResize(120, 30), 150);
    else options.onResize(120, 30);
    return {
      input: state.input,
      write: (data: string) => {
        shown += data;
      },
      resetAndWrite: (data: string) => {
        shown = data;
      },
      clearSelection: () => {},
      focus: () => {},
      hasSelection: () => false,
      getLineAt: () => ({ text: shown, range: { start: { y: 6 }, end: { y: 7 } } }),
      historyText: () => shown,
      setVisible: () => {},
      setTheme: () => {},
      fit: () => {},
      isAtBottom: () => true,
      isAlternateScreen: () => shown.lastIndexOf("\x1b[?1049h") > shown.lastIndexOf("\x1b[?1049l"),
      scrollToBottom: () => {},
      refreshLinkActivation: () => {},
      resendSize: () => {},
      dispose: () => {},
    };
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("window", {
    setTimeout: (run: () => void, wait: number) => setTimeout(run, wait),
    clearTimeout: (timer: number) => clearTimeout(timer),
    innerHeight: 800,
    innerWidth: 1200,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
  });
  vi.stubGlobal("document", {
    hasFocus: () => true,
    body: {},
    documentElement: { classList: { contains: () => false } },
    querySelector: () => null,
    createElement: () => ({ getContext: () => null }),
  });
  vi.stubGlobal("getComputedStyle", () => ({
    colorScheme: "light",
    backgroundColor: "",
    color: "",
    getPropertyValue: () => "",
  }));
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("says why a terminal could not be opened, however late the answer comes", async () => {
  await show(EMPTY_TERMINAL_SESSION_STATE);
  expect(shown).toBe("");
  // The answer to the request that opens it: no output came, so the version stays zero.
  await show({
    ...EMPTY_TERMINAL_SESSION_STATE,
    status: "error",
    error: "This folder is not there: /repo",
  });
  expect(shown).toContain("This folder is not there: /repo");
});

it.each([
  { platform: "MacIntel", key: "2", metaKey: true, app: true },
  {
    platform: "MacIntel",
    key: "]",
    code: "BracketRight",
    metaKey: true,
    shiftKey: true,
    app: true,
  },
  { platform: "MacIntel", key: "o", metaKey: true, app: true },
  { platform: "Linux", key: "]", code: "BracketRight", ctrlKey: true, shiftKey: true, app: true },
  // What a shell reads itself, and a chord the app does not use, stay in the terminal.
  { platform: "Linux", key: "o", ctrlKey: true, app: false },
  { platform: "MacIntel", key: "o", ctrlKey: true, app: false },
  { platform: "MacIntel", key: "9", metaKey: true, altKey: true, app: false },
])("gives $key ($platform) to the app: $app", async ({ platform, app, ...keys }) => {
  vi.stubGlobal("navigator", { platform });
  await show(EMPTY_TERMINAL_SESSION_STATE);
  const { beforeKey } = state.createSurface.mock.calls[0]![1];
  const event = {
    type: "keydown",
    code: "",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault: () => {},
    stopPropagation: () => {},
    ...keys,
  };
  expect(beforeKey(event)).toBe(!app);
});

const running = (outputs: ReadonlyArray<string>) =>
  combineTerminalSessionState(
    null,
    outputs.reduce(
      (current, data) =>
        applyTerminalAttachStreamEvent(current, {
          type: "output",
          threadId: "chat",
          terminalId: "term-1",
          data,
        }),
      nextTerminalAttachSeedState(),
    ),
  );
const sizes = () => state.resize.mock.calls.map(([input]) => [input.cols, input.rows]);

it.each([
  new PreferredEditorUnavailableError({
    environmentId: threadRef.environmentId,
    targetPath: "/repo/src/build.ts:12:4",
    availableEditorIds: [],
  }),
  new RemoteEditorOpenError({ targetPath: "/repo/src/build.ts:12:4", reachable: false }),
])("opens the linked line in Files without disturbing the shell on $_tag", async (error) => {
  await show(running(["src/build.ts:12:4 error\r\n$ "]));
  const activate = () =>
    act(async () => {
      state.createSurface.mock.calls[0]![1].onLinkActivate("src/build.ts:12:4", {});
    });
  const panel = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
  await activate();
  expect(state.openEditor).toHaveBeenCalledWith(error.targetPath);
  expect(panel().isOpen).toBe(false);
  state.openEditor.mockResolvedValue(AsyncResult.failure(Cause.fail(error)));
  await activate();
  expect(panel()).toMatchObject({
    isOpen: true,
    activeSurfaceId: "file:src/build.ts",
    surfaces: expect.arrayContaining([expect.objectContaining({ revealLine: 12 })]),
  });
  expect(shown).toBe("src/build.ts:12:4 error\r\n$ ");
});

it("rechecks file access and leaves a newer panel choice alone after a failed editor launch", async () => {
  await show(running(["main.ts:4\r\n$ "]));
  const error = new RemoteEditorOpenError({ targetPath: "/repo/main.ts:4", reachable: false });
  state.openEditor.mockResolvedValue(AsyncResult.failure(Cause.fail(error)));
  const { onLinkActivate } = state.createSurface.mock.calls[0]![1];
  const panel = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
  await act(async () => {
    onLinkActivate("main.ts:4", {});
    state.canRead = false;
  });
  expect(state.notice).toHaveBeenCalledOnce();
  expect(panel().isOpen).toBe(false);
  expect(shown).toBe("main.ts:4\r\n$ ");
  state.canRead = true;
  await act(async () => {
    onLinkActivate("main.ts:4", {});
    useRightPanelStore.getState().openFile(threadRef, "later.txt");
  });
  expect(panel().activeSurfaceId).toBe("file:later.txt");
});

it("offers the clicked error line and keeps it even if the terminal scrolls under the menu", async () => {
  await show(running(["build failed"]));
  const open = async () => {
    await act(async () => {
      state.createSurface.mock.calls[0]![1].onContextMenu({
        preventDefault: () => {},
        clientX: 30,
        clientY: 40,
      });
    });
  };
  state.menu.mockImplementationOnce(async () => {
    shown = "later output";
    return "add-to-chat";
  });
  await open();
  expect(state.menu.mock.calls[0]![0]).toEqual(
    expect.arrayContaining([
      { id: "add-to-chat", label: "Add line to chat", disabled: false },
      { id: "copy", label: "Copy", disabled: true },
    ]),
  );
  expect(state.add).toHaveBeenCalledWith({
    terminalId: "term-1",
    terminalLabel: "Terminal 1",
    lineStart: 7,
    lineEnd: 8,
    text: "build failed",
  });
  shown = "   ";
  state.menu.mockResolvedValueOnce("add-to-chat");
  await open();
  expect(state.add).toHaveBeenCalledTimes(1);
});

it("saves or attaches the same terminal history and checks the grant again after the menu", async () => {
  await show(running(["first\n", "last"]));
  const open = async (id: string, revoke = false) => {
    state.menu.mockImplementationOnce(async () => {
      if (revoke) state.allowed = false;
      return id;
    });
    await act(async () => {
      state.createSurface.mock.calls[0]![1].onContextMenu({
        preventDefault: () => {},
        clientX: 0,
        clientY: 0,
      });
    });
  };
  await open("save-history");
  const [file, name] = state.download.mock.calls[0]!;
  expect(name).toMatch(/\.txt$/);
  expect(await file.text()).toBe("first\nlast");
  await open("attach-history");
  expect(await state.add.mock.calls[0]![0].text()).toBe("first\nlast");
  await open("save-history", true);
  expect(state.download).toHaveBeenCalledTimes(1);
});

it("asks a full-screen program for its whole picture when only the end of it is kept", async () => {
  vi.useFakeTimers();
  const program = ["prompt % ", "\u001b[?1049hbar at the bottom"];
  await show(running([...program, ...Array.from({ length: 80 }, () => "x".repeat(8 * 1024))]));
  expect(shown).not.toContain("bar at the bottom");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  // Such programs draw everything again when their size changes, and end at the size they had.
  expect(sizes()).toEqual([
    [120, 30],
    [120, 29],
    [120, 30],
  ]);
});

it("defers a partial full-screen redraw if the window lost focus before catch-up", async () => {
  vi.useFakeTimers();
  const session = running(["old"]);
  await show(session);
  state.resize.mockClear();
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const updated = applyTerminalAttachStreamEvent(session, {
    type: "output",
    threadId: "chat",
    terminalId: "term-1",
    data: "\x1b[?1049hheader" + "x".repeat(540_000),
  });
  await show(combineTerminalSessionState(null, updated));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(sizes()).toEqual([]);
});

it("leaves a program alone whose picture is whole", async () => {
  vi.useFakeTimers();
  await show(running(["prompt % ", "\u001b[?1049hbar at the bottom"]));
  expect(shown).toContain("bar at the bottom");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(sizes()).toEqual([[120, 30]]);
});

it.each([false, true])(
  "restores a partial screen measured after replay unless the program ended (ended=%s)",
  async (ended) => {
    vi.useFakeTimers();
    delayFirstFit = true;
    const session = running(["prompt % \x1b[?1049hheader", "x".repeat(530_000)]);
    await show(session);
    expect(shown).not.toContain("header");
    expect(sizes()).toEqual([]);
    if (ended) {
      await show(
        combineTerminalSessionState(
          null,
          applyTerminalAttachStreamEvent(session, {
            type: "output",
            threadId: "chat",
            terminalId: "term-1",
            data: "\x1b[?1049lprompt % ",
          }),
        ),
      );
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(sizes()).toEqual(
      ended
        ? [[120, 30]]
        : [
            [120, 30],
            [120, 29],
            [120, 30],
          ],
    );
  },
);

it.each([
  { when: "during output", exitCode: 7, exitSignal: null, reason: "code 7" },
  { when: "while away", exitCode: 0, exitSignal: 15, reason: "signal 15" },
])(
  "keeps the last output of a terminal that failed $when",
  async ({ when, exitCode, exitSignal, reason }) => {
    vi.useFakeTimers();
    const session = running(["starting\r\n"]);
    if (when === "during output") await show(session);
    const last = applyTerminalAttachStreamEvent(session, {
      type: "output",
      threadId: "chat",
      terminalId: "term-1",
      data: "build failed",
    });
    const ended = applyTerminalAttachStreamEvent(last, {
      type: "exited",
      threadId: "chat",
      terminalId: "term-1",
      exitCode,
      exitSignal,
    });
    await show(combineTerminalSessionState(null, ended));
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(state.close).not.toHaveBeenCalled();
    expect(shown).toContain("starting\r\nbuild failed\r\n[terminal]");
    expect(shown).toContain(reason);
    expect(state.input.readOnly).toBe(true);
    state.createSurface.mock.calls[0]![1].onData("oops");
    expect(state.write).not.toHaveBeenCalled();
    await show(running(["new shell$ "]));
    expect(shown).toBe("new shell$ ");
    expect(state.input.readOnly).toBe(false);
  },
);

it("reports a remote close even if it follows a normal exit in the same turn", async () => {
  vi.useFakeTimers();
  const session = { ...running(["$ "]), shellId: "original" };
  await show(session);
  await show({ ...session, status: "exited", exitCode: 0 });
  await show({ ...session, status: "closed" });
  await act(async () => {
    await vi.runAllTimersAsync();
  });
  expect(state.close).toHaveBeenCalledExactlyOnceWith({ status: "closed", shellId: "original" });
});

it.each([
  { how: "successful exit", typed: "", exitCode: 0 },
  // A bare `exit` takes over the code of the command before it.
  { how: "exit typed after a failed command", typed: "exit\r", exitCode: 1 },
])("still closes after a $how", async ({ typed, exitCode }) => {
  vi.useFakeTimers();
  const session = running(["$ exit\r\n"]);
  await show(session);
  if (typed) await act(async () => state.createSurface.mock.calls[0]![1].onData(typed));
  const ended = applyTerminalAttachStreamEvent(session, {
    type: "exited",
    threadId: "chat",
    terminalId: "term-1",
    exitCode,
    exitSignal: 0,
  });
  await show(combineTerminalSessionState(null, ended));
  await act(async () => {
    await vi.runAllTimersAsync();
  });
  expect(state.close).toHaveBeenCalledOnce();
});

it.each(["restart", "another chat", "reattach"])(
  "keeps a new shell's startup error after input in the previous shell (%s)",
  async (change) => {
    vi.useFakeTimers();
    const first = running(["$ "]);
    await show(first);
    await act(async () => state.createSurface.mock.calls[0]![1].onData("false\r"));

    const target =
      change === "another chat" ? { ...threadRef, threadId: ThreadId.make("next") } : threadRef;
    const next =
      change === "restart"
        ? applyTerminalAttachStreamEvent(first, {
            type: "restarted",
            threadId: target.threadId,
            terminalId: "term-1",
            snapshot: {
              threadId: target.threadId,
              terminalId: "term-1",
              cwd: "/repo",
              worktreePath: null,
              status: "running",
              pid: 4194300,
              history: "startup failed",
              exitCode: null,
              exitSignal: null,
              label: "Terminal",
              updatedAt: "2026-12-26T12:00:00.000Z",
            },
          })
        : running(["startup failed"]);
    const ended = applyTerminalAttachStreamEvent(next, {
      type: "exited",
      threadId: target.threadId,
      terminalId: "term-1",
      exitCode: 7,
      exitSignal: null,
    });
    // Restart and exit can arrive in the same render.
    await show(combineTerminalSessionState(null, ended), target);
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(state.close).not.toHaveBeenCalled();
    expect(shown).toContain("startup failed\r\n[terminal] Process exited with code 7");
  },
);

it("does not close a different chat while its shell is still opening", async () => {
  vi.useFakeTimers();
  await show({ ...running(["bye"]), status: "exited", exitCode: 0 });
  await show(EMPTY_TERMINAL_SESSION_STATE, { ...threadRef, threadId: ThreadId.make("next") });
  await act(async () => {
    await vi.runAllTimersAsync();
  });
  expect(state.close).not.toHaveBeenCalled();
});

it("handles two successive exits even when a fast restart never showed as running", async () => {
  vi.useFakeTimers();
  const first = { ...running(["error"]), status: "exited" as const, exitCode: 1 };
  await show(first);
  await show({ ...first, version: first.version + 1, lifecycleVersion: 1, exitCode: 0 });
  await act(async () => {
    await vi.runAllTimersAsync();
  });
  expect(state.close).toHaveBeenCalledOnce();
});

it("replays catch-up and reconnect snapshots into one surface until the shell changes", async () => {
  const snapshot = {
    threadId: threadRef.threadId,
    terminalId: "term-1",
    cwd: "/repo",
    worktreePath: null,
    status: "running" as const,
    pid: 4194300,
    exitCode: null,
    exitSignal: null,
    label: "Terminal",
    updatedAt: "2026-12-26T12:00:00.000Z",
  };
  const attach = (
    buffer: ReturnType<typeof nextTerminalAttachSeedState>,
    history: string,
    shellId = "first",
  ) =>
    applyTerminalAttachStreamEvent(buffer, {
      type: "snapshot",
      snapshot: { ...snapshot, history, shellId },
    });
  const open = nextTerminalAttachSeedState();
  await show(combineTerminalSessionState(null, open));
  const initial = attach(open, "one");
  await show(combineTerminalSessionState(null, initial));
  await show(combineTerminalSessionState(null, attach(initial, "after flood")));
  expect(shown).toBe("after flood");
  expect(state.createSurface).toHaveBeenCalledOnce();

  const seed = nextTerminalAttachSeedState();
  await show(combineTerminalSessionState(null, seed));
  await show(combineTerminalSessionState(null, attach(seed, "back online")));
  expect(shown).toBe("back online");
  expect(state.createSurface).toHaveBeenCalledOnce();
  const previous = state.createSurface.mock.calls[0]![1];
  // The same PID can belong to another process after the server restarts.
  await show(
    combineTerminalSessionState(null, attach(nextTerminalAttachSeedState(), "new", "second")),
  );
  expect(state.createSurface).toHaveBeenCalledTimes(2);
  previous.onData("stale");
  expect(state.write).not.toHaveBeenCalled();
  expect(shown).toBe("new");
});

it.each(["before", "after"])(
  "says that typing was lost when the refusal arrives %s the next shell",
  async (when) => {
    const refusals: Array<() => void> = [];
    const refuse = () =>
      act(async () => {
        for (const answer of refusals.splice(0)) answer();
      });
    await show({ ...running(["$ "]), shellId: "first" });
    const first = state.createSurface.mock.calls.at(-1)![1];
    state.write.mockImplementation(
      () =>
        new Promise((resolve) => {
          refusals.push(() =>
            resolve(
              AsyncResult.failure(
                Cause.fail(
                  new TerminalSessionLookupError({ threadId: "chat", terminalId: "term-1" }),
                ),
              ),
            ),
          );
        }),
    );
    first.onReply("\x1b[0n");
    await refuse();
    first.onData("l");
    first.onData("s");
    if (when === "before") await refuse();
    expect(state.notice).not.toHaveBeenCalled();
    await show({ ...running(["$ "]), shellId: "second" });
    await refuse();
    expect(new Set(state.notice.mock.calls.map(([notice]) => notice.id)).size).toBe(1);
    expect(state.notice).toHaveBeenCalledWith(
      expect.objectContaining({ title: "The terminal restarted" }),
    );
    // Told once. The next restart has lost nothing.
    state.notice.mockReset();
    state.write.mockReset();
    state.createSurface.mock.calls.at(-1)![1].onData("ls");
    await show({ ...running(["$ "]), shellId: "third" });
    expect(state.notice).not.toHaveBeenCalled();
  },
);

it("distinguishes typing from automatic replies and keeps both with their shell across reconnect", async () => {
  const data = "\x1b[0n";
  const write = { threadId: threadRef.threadId, terminalId: "term-1", data };
  await show(EMPTY_TERMINAL_SESSION_STATE);
  await show({ ...running(["$ "]), shellId: "first" });
  const initial = state.createSurface.mock.calls.at(-1)![1];
  initial.onData(data);
  initial.onReply(data);
  await show(EMPTY_TERMINAL_SESSION_STATE);
  initial.onData("while reconnecting");
  initial.onReply(data);
  await show({ ...running(["$ "]), shellId: "second" });
  initial.onReply(data);
  state.createSurface.mock.calls.at(-1)![1].onReply(data);
  expect(state.write.mock.calls).toEqual([
    [{ ...write, expectedShellId: "first" }],
    [{ ...write, replyToShellId: "first" }],
    [{ ...write, data: "while reconnecting", expectedShellId: "first" }],
    [{ ...write, replyToShellId: "first" }],
    [{ ...write, replyToShellId: "second" }],
  ]);
});

it.each(["chat", "restart", "reattach"])(
  "drops an old surface's input and final fit after a %s",
  async (change) => {
    vi.useFakeTimers();
    const first = running(["$ "]);
    await show(first);
    const previous = state.createSurface.mock.calls[0]![1];
    const target =
      change === "chat" ? { ...threadRef, threadId: ThreadId.make("other") } : threadRef;
    await show(
      change === "restart" ? { ...first, lifecycleVersion: 1 } : running(["new$ "]),
      target,
    );
    state.resize.mockClear();
    previous.onData("paste from the previous shell");
    previous.onResize(80, 24);
    expect(state.write).not.toHaveBeenCalled();
    expect(state.resize).not.toHaveBeenCalled();
    const current = state.createSurface.mock.calls.at(-1)![1];
    current.onData("new");
    expect(state.write).toHaveBeenCalledExactlyOnceWith({
      threadId: target.threadId,
      terminalId: "term-1",
      data: "new",
    });
  },
);

it("does not finish a full-screen redraw in a replacement shell", async () => {
  vi.useFakeTimers();
  const first = running(["\x1b[?1049hheader", "x".repeat(530_000)]);
  await show(first);
  expect(sizes()).toContainEqual([120, 29]);
  await show(running(["next$ "]));
  state.resize.mockClear();
  await act(async () => {
    await vi.runAllTimersAsync();
  });
  expect(sizes()).toEqual([]);
});

it("warns once for unanswered typing in a surviving terminal, without echoing or repeating it", async () => {
  await show({ ...running(["$ "]), shellId: "same" });
  const terminal = state.createSurface.mock.calls.at(-1)![1];
  state.write.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  await act(async () => terminal.onReply("\x1b[0n"));
  expect(state.notice).not.toHaveBeenCalled();
  await act(async () => {
    terminal.onData("private input");
    terminal.onData("\r");
  });
  expect(state.write).toHaveBeenCalledTimes(3);
  expect(state.notice).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "warning",
      description: expect.stringMatching(/check the terminal/i),
    }),
  );
  expect(JSON.stringify(state.notice.mock.calls) + shown).not.toContain("private input");
  await show({ ...running(["$ "]), shellId: "other" });
  expect(state.notice).toHaveBeenCalledOnce();
});

it("still warns if the shell changes before the lost reply is reported", async () => {
  await show({ ...running(["$ "]), shellId: "one" });
  const terminal = state.createSurface.mock.calls.at(-1)![1];
  let interrupt!: () => void;
  state.write.mockReturnValueOnce(
    new Promise((resolve) => {
      interrupt = () => resolve(AsyncResult.failure(Cause.interrupt()));
    }),
  );
  await act(async () => terminal.onData("ls\r"));
  await show({ ...running(["$ "]), shellId: "two" });
  await act(async () => interrupt());
  expect(state.notice).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "warning",
      description: expect.stringMatching(/may have arrived/i),
    }),
  );
});

it("says once that typing was not sent while offline, and that a restarted shell never got it", async () => {
  await show({ ...running(["$ "]), shellId: "one" });
  const terminal = state.createSurface.mock.calls.at(-1)![1];
  const offline = new EnvironmentRpcUnavailableError({
    environmentId: "mac",
    message: "Mac was not connected.",
    notSent: true,
  });
  state.write.mockResolvedValue(AsyncResult.failure(Cause.fail(offline)));
  for (const key of ["l", "s", "\r"]) await act(async () => terminal.onData(key));
  expect(JSON.stringify(state.notice.mock.calls)).not.toMatch(/may have arrived/);
  expect(shown.match(/Mac was not connected\./g)).toHaveLength(1);
  await show({ ...running(["$ "]), shellId: "two" });
  expect(state.notice).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      title: "The terminal restarted",
      description: "What you typed meanwhile was not sent.",
    }),
  );
});

it("shows one notice when the connection drops halfway through a line", async () => {
  await show({ ...running(["$ "]), shellId: "one" });
  const terminal = state.createSurface.mock.calls.at(-1)![1];
  const offline = new EnvironmentRpcUnavailableError({
    environmentId: "mac",
    message: "Mac was not connected.",
    notSent: true,
  });
  state.write
    .mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()))
    .mockResolvedValue(AsyncResult.failure(Cause.fail(offline)));
  for (const key of ["l", "s", "\r"]) await act(async () => terminal.onData(key));
  expect(state.notice).toHaveBeenCalledOnce();
  expect(shown).not.toContain("Mac was not connected.");
  await show({ ...running(["$ "]), shellId: "two" });
  // The same notice, brought up to date.
  expect(new Set(state.notice.mock.calls.map(([notice]) => notice.id)).size).toBe(1);
});
