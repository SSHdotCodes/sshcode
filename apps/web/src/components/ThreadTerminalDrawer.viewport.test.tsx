import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  applyTerminalAttachStreamEvent,
  combineTerminalSessionState,
  EMPTY_TERMINAL_SESSION_STATE,
  nextTerminalAttachSeedState,
  type TerminalSessionState,
} from "@t3tools/client-runtime/state/terminal";
import { AsyncResult } from "effect/reactivity";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  createSurface: vi.fn(),
  resize: vi.fn(),
  write: vi.fn(),
  close: vi.fn(),
  input: { readOnly: false },
  session: null as unknown,
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("../hooks/useSettings", () => ({
  getClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select(DEFAULT_CLIENT_SETTINGS),
}));
vi.mock("../editorPreferences", () => ({ useOpenInPreferredEditor: () => vi.fn() }));
vi.mock("../localApi", () => ({ readLocalApi: () => null }));
vi.mock("../state/server", () => ({ serverEnvironment: { configValueAtom: () => "config" } }));
vi.mock("../state/preview", () => ({ previewEnvironment: { open: "open" } }));
vi.mock("../state/terminal", () => ({ terminalEnvironment: { resize: "resize", write: "write" } }));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => async (request: { input: unknown }) => {
    if (command === "resize") state.resize(request.input);
    if (command === "write") state.write(request.input);
    return AsyncResult.success(undefined);
  },
}));
vi.mock("../state/terminalSessions", () => ({ useAttachedTerminalSession: () => state.session }));
vi.mock("~/terminal/ghostty/surface", () => ({
  GhosttyTerminalSurface: { create: state.createSurface },
}));
vi.mock("../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("~/lib/selectionActions", () => ({
  observeSelectionActions: () => ({ pending: false, cancel: () => {}, dispose: () => {} }),
  resolveSelectionActionPosition: () => ({ x: 0, y: 0 }),
}));

import { TerminalViewport } from "./ThreadTerminalDrawer";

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
      onSessionExited={state.close}
      focusRequestId={0}
      autoFocus={false}
      visible={true}
      resizeEpoch={0}
      drawerHeight={200}
      keybindings={[]}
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

it("addresses only automatic replies to the shell that asked, including after reconnect", async () => {
  const data = "\x1b[0n";
  const write = { threadId: threadRef.threadId, terminalId: "term-1", data };
  await show(EMPTY_TERMINAL_SESSION_STATE);
  await show({ ...running(["$ "]), shellId: "first" });
  const initial = state.createSurface.mock.calls.at(-1)![1];
  initial.onData(data);
  initial.onReply(data);
  await show({ ...running(["$ "]), shellId: "second" });
  initial.onReply(data);
  state.createSurface.mock.calls.at(-1)![1].onReply(data);
  expect(state.write.mock.calls).toEqual([
    [write],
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
