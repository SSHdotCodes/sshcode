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

const show = async (session: TerminalSessionState) => {
  state.session = session;
  const element = (
    <TerminalViewport
      advancedTypography={false}
      threadRef={threadRef}
      threadId={threadRef.threadId}
      terminalId="term-1"
      terminalLabel="Terminal 1"
      cwd="/repo"
      onSessionExited={() => {}}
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
  state.resize.mockReset();
  state.createSurface.mockReset().mockImplementation(async (_mount, options) => {
    options.onResize(120, 30);
    return {
      input: { readOnly: false },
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

it("leaves a program alone whose picture is whole", async () => {
  vi.useFakeTimers();
  await show(running(["prompt % ", "\u001b[?1049hbar at the bottom"]));
  expect(shown).toContain("bar at the bottom");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  expect(sizes()).toEqual([[120, 30]]);
});
