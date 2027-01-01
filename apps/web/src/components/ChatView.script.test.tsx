// @vitest-environment jsdom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  RunId,
  type ProjectScript,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, useEffect, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { selectThreadDiffPanelSelection, useDiffPanelStore } from "../diffPanelStore";
import { reconcilePreviewServerSessions } from "../previewStateStore";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";
import { useRightPanelStore } from "../rightPanelStore";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { registerSettleAndAdvance } from "../settleAndAdvance";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { makeThreadFixture } from "../test-fixtures";
import { deferred } from "../test/deferred";
import ChatView from "./ChatView";
import { toastManager } from "./ui/toast";
import type { RightPanelTabs } from "./RightPanelTabs";

const thread = makeThreadFixture();
const threadRef = scopeThreadRef(thread.environmentId, thread.id);
const bootstrap = { shell: thread, detailRef: null };
const project = {
  id: thread.projectId,
  environmentId: thread.environmentId,
  title: "Project",
  workspaceRoot: "/work/project",
  scripts: [
    { id: "test", name: "Test", command: "pnpm test", icon: "test", runOnWorktreeCreate: false },
  ] satisfies ProjectScript[],
};
const state = vi.hoisted(() => ({
  failClose: false,
  interruptScript: null as "open" | "write" | "delete" | null,
  focusedShells: null as string[] | null,
  drawer: null as null | {
    onCloseTerminal: (id: string, end?: { status: "exited" | "closed"; shellId: string }) => void;
  },
  sent: [] as Array<{
    readonly terminalId?: string;
    readonly data?: string;
    readonly expectedShellId?: string;
  }>,
  sessions: [] as ReadonlyArray<unknown>,
  panel: null as unknown as {
    readonly onRunProjectScript: (script: ProjectScript) => void;
    readonly onDeleteProjectScript: (id: string) => Promise<unknown>;
    readonly onOpenChanges: () => void;
  },
  tabs: null as unknown as Pick<
    ComponentProps<typeof RightPanelTabs>,
    "onCloseOtherSurfaces" | "onCloseSurfacesToRight" | "onCloseAllSurfaces"
  >,
  confirm: vi.fn<(question: string) => Promise<boolean>>(),
  config: null as unknown,
  environments: null as unknown,
}));

vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: () => bootstrap,
  useThreadShell: () => thread,
  useProject: () => project,
  useServerConfig: () => state.config,
  useEnvironmentSupportsServerBrowser: () => state.config !== null,
}));
vi.mock("../state/environments", async (load) => {
  const real = await load<typeof import("../state/environments")>();
  return { ...real, useEnvironments: () => state.environments ?? real.useEnvironments() };
});
vi.mock("../state/session", async (load) => ({
  ...(await load<typeof import("../state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../state/terminalSessions", async (load) => ({
  ...(await load<typeof import("../state/terminalSessions")>()),
  useKnownTerminalSessions: () => state.sessions,
  useThreadRunningTerminalIds: () => [],
}));
vi.mock("../state/use-atom-command", async (load) => ({
  ...(await load<typeof import("../state/use-atom-command")>()),
  useAtomCommand: () => async (command: { readonly input: (typeof state.sent)[number] }) => {
    state.sent.push(command.input);
    if (state.interruptScript === "delete" && command.input && "patch" in command.input)
      return AsyncResult.failure(Cause.interrupt());
    if (
      state.interruptScript &&
      command.input?.terminalId &&
      (command.input.data ? "write" : "open") === state.interruptScript
    )
      return AsyncResult.failure(Cause.interrupt());
    if (state.failClose && command.input && "deleteHistory" in command.input)
      return AsyncResult.failure(Cause.fail(new Error("Connection lost")));
    return AsyncResult.success({ shellId: "opened" });
  },
}));
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./chat/ChatComposer", () => ({ ChatComposer: () => null }));
vi.mock("./RightPanelTabs", () => ({
  RightPanelTabs: (props: typeof state.tabs & { children: ReactNode }) => {
    state.tabs = props;
    return state.focusedShells ? props.children : null;
  },
}));
vi.mock("~/localApi", async (load) => ({
  ...(await load<typeof import("~/localApi")>()),
  readLocalApi: () => ({ dialogs: { confirm: state.confirm } }),
}));
vi.mock("./LazyThreadTerminalDrawer", () => ({
  default: function Terminal(
    props: NonNullable<typeof state.drawer> & {
      mode?: string;
      visible: boolean;
      activeTerminalId: string;
      focusRequestId: number;
    },
  ) {
    if (props.mode !== "panel") state.drawer = props;
    // As in the renderer, a new request hands the keyboard to this terminal.
    useEffect(() => {
      if (props.visible) state.focusedShells?.push(props.activeTerminalId);
    }, [props.visible, props.activeTerminalId, props.focusRequestId]);
    return null;
  },
}));
vi.mock("./chat/ThreadDetailsPanel", () => ({
  ThreadDetailsPanel: (props: typeof state.panel) => {
    state.panel = props;
    return null;
  },
}));

const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  useRightPanelStore.setState({ byThreadKey: {} });
  useDiffPanelStore.setState({ byThreadKey: {}, branchBaseRefByThreadKey: {} });
  useTerminalUiStateStore.setState({
    terminalUiStateByThreadKey: {},
    suppressedTerminalIdsByThreadKey: {},
  });
  state.failClose = false;
  state.interruptScript = null;
  state.focusedShells = null;
  state.drawer = null;
  state.config = null;
  state.environments = null;
  vi.unstubAllGlobals();
});

const session = (terminalId: string) => ({
  target: { environmentId: thread.environmentId, threadId: thread.id, terminalId },
  state: { summary: null },
});
const show = () =>
  act(async () =>
    root.render(
      <AppAtomRegistryProvider>
        <RouterContextProvider router={router}>
          <ChatView routeKind="server" environmentId={thread.environmentId} threadId={thread.id} />
        </RouterContextProvider>
      </AppAtomRegistryProvider>,
    ),
  );
/** Runs an action and says which terminal its command went to. */
async function startAction() {
  await show();
  state.sent.length = 0;
  await act(async () =>
    state.panel.onRunProjectScript({
      id: "test",
      name: "Test",
      command: "pnpm test",
      icon: "test",
      runOnWorktreeCreate: false,
    }),
  );
}

async function runAction() {
  await startAction();
  const typed = state.sent.find((input) => input.data !== undefined)!;
  expect(typed.data).toBe("pnpm test\r");
  expect(typed.expectedShellId).toBe("opened");
  const [drawer] = Object.values(useTerminalUiStateStore.getState().terminalUiStateByThreadKey);
  return { terminalId: typed.terminalId, drawer };
}

it("an action runs in the drawer it opens, not in a terminal of the right panel", async () => {
  state.sessions = [session("term-1")];
  useRightPanelStore.getState().openTerminal(threadRef, "term-1");
  const { terminalId, drawer } = await runAction();
  expect(terminalId).not.toBe("term-1");
  expect(drawer).toMatchObject({ terminalOpen: true, terminalIds: [terminalId] });
});

it.each([
  ["the chat's first terminal", []],
  ["an idle one that is there", ["term-3"]],
])("an action without a terminal in the right panel runs in %s", async (_which, known) => {
  state.sessions = known.map(session);
  const { terminalId, drawer } = await runAction();
  expect(terminalId).toBe(known[0] ?? "term-1");
  expect(drawer).toMatchObject({
    terminalOpen: true,
    terminalIds: [terminalId],
    activeTerminalId: terminalId,
  });
});

it.each(["closed", "exited"] as const)("only cleans up its own shell after %s", async (status) => {
  state.sessions = [session("term-1")];
  useTerminalUiStateStore.getState().newTerminal(threadRef, "term-1");
  await show();
  state.sent.length = 0;
  await act(async () => state.drawer!.onCloseTerminal("term-1", { status, shellId: "first" }));
  expect(state.sent.filter((input) => input.terminalId)).toEqual(
    status === "closed"
      ? []
      : [
          {
            threadId: thread.id,
            terminalId: "term-1",
            expectedShellId: "first",
            deleteHistory: true,
          },
        ],
  );
  expect(
    useTerminalUiStateStore.getState().terminalUiStateByThreadKey[scopedThreadKey(threadRef)]
      ?.terminalOpen,
  ).toBeFalsy();
});

it("a lost close acknowledgement cannot type into the terminal or hide it from the next list", async () => {
  state.sessions = [session("term-1")];
  useTerminalUiStateStore.getState().newTerminal(threadRef, "term-1");
  await show();
  state.sent.length = 0;
  state.failClose = true;
  await act(async () => state.drawer!.onCloseTerminal("term-1"));
  expect(state.sent.filter((input) => input.terminalId)).toEqual([
    { threadId: thread.id, terminalId: "term-1", deleteHistory: true },
  ]);
  await act(async () =>
    useTerminalUiStateStore.getState().reconcileTerminalIds(threadRef, ["term-1"]),
  );
  expect(
    useTerminalUiStateStore.getState().terminalUiStateByThreadKey[scopedThreadKey(threadRef)]
      ?.terminalIds,
  ).toEqual(["term-1"]);
});

const openTabs = () =>
  useRightPanelStore
    .getState()
    .byThreadKey[scopedThreadKey(threadRef)]?.surfaces.map((surface) => surface.id) ?? [];

const toggleDrawer = () =>
  act(async () => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true, cancelable: true }),
    );
  });

it("only hands the keyboard to the requested shell when restoring a maximized terminal tab", async () => {
  state.sessions = [session("drawer"), session("side")];
  state.focusedShells = [];
  useTerminalUiStateStore.getState().newTerminal(threadRef, "drawer");
  const panels = useRightPanelStore.getState();
  panels.openTerminal(threadRef, "side");
  panels.setMaximized(threadRef, true);
  await show();
  state.focusedShells.length = 0;
  await toggleDrawer();
  expect(state.focusedShells).toEqual(["drawer"]);
});

it.each([
  ["sheet", false],
  ["sheet", true],
  ["maximized", false],
  ["maximized", true],
  ["inline", false],
] as const)(
  "reveals the terminal beside or behind a %s panel (already open: %s)",
  async (mode, alreadyOpen) => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: mode === "sheet" && query === RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY,
      addEventListener() {},
      removeEventListener() {},
    }));
    state.sessions = [session("term-1")];
    if (alreadyOpen) useTerminalUiStateStore.getState().newTerminal(threadRef, "term-1");
    const panels = useRightPanelStore.getState();
    panels.open(threadRef, "files");
    panels.setMaximized(threadRef, mode === "maximized");
    await show();
    const drawer = () =>
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey[scopedThreadKey(threadRef)];
    await toggleDrawer();
    const panel = useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]!;
    expect(panel.isOpen).toBe(mode !== "sheet");
    expect(panel.maximized).toBeFalsy();
    expect(openTabs()).toEqual(["files"]);
    expect(drawer()).toMatchObject({ terminalOpen: true, terminalIds: ["term-1"] });
    await toggleDrawer();
    expect(drawer()?.terminalOpen).toBe(false);
  },
);

it("keeps both panes when a terminal splits while its close confirmation is open", async () => {
  state.sessions = ["term-1", "term-2"].map((id) => ({
    ...session(id),
    state: { summary: { shellId: "shell-" + id, label: id } },
  }));
  const panel = useRightPanelStore.getState();
  panel.openTerminal(threadRef, "term-1");
  await show();
  const answer = deferred<boolean>();
  state.confirm.mockReset().mockReturnValueOnce(answer.promise);
  state.sent.length = 0;
  await act(async () => state.tabs.onCloseAllSurfaces());
  expect(state.confirm).toHaveBeenCalledOnce();
  await act(async () => panel.splitTerminal(threadRef, "terminal:term-1", "term-2"));
  await act(async () => answer.resolve(true));
  expect(openTabs()).toEqual(["terminal:term-1"]);
  expect(state.sent.filter((input) => "deleteHistory" in input)).toEqual([]);
});

it("closes the other chosen tabs when one of them ended by itself during the question", async () => {
  state.sessions = ["term-1", "term-2"].map((id) => ({
    ...session(id),
    state: { summary: { shellId: "shell-" + id, label: id } },
  }));
  const panel = useRightPanelStore.getState();
  panel.openTerminal(threadRef, "term-1");
  panel.openTerminal(threadRef, "term-2");
  panel.open(threadRef, "diff");
  await show();
  const answer = deferred<boolean>();
  state.confirm.mockReset().mockReturnValueOnce(answer.promise);
  await act(async () => state.tabs.onCloseAllSurfaces());
  expect(state.confirm).toHaveBeenCalledOnce();
  await act(async () => panel.closeTerminal(threadRef, "terminal:term-1", "term-1"));
  await act(async () => answer.resolve(true));
  expect(openTabs()).toEqual([]);
});

it("a confirmation for one shell cannot close another that took its number", async () => {
  const list = (shellId: string) => {
    state.sessions = [
      { ...session("term-1"), state: { summary: { shellId, label: "Terminal 1" } } },
    ];
    return show();
  };
  useRightPanelStore.getState().openTerminal(threadRef, "term-1");
  await list("original");
  let confirm!: (answer: boolean) => void;
  state.confirm.mockReset().mockReturnValueOnce(
    new Promise((resolve) => {
      confirm = resolve;
    }),
  );
  state.sent.length = 0;
  await act(async () => state.tabs.onCloseAllSurfaces());
  expect(state.confirm).toHaveBeenCalledOnce();
  await list("replacement");
  await act(async () => confirm(true));
  expect(state.sent.filter((input) => input.terminalId)).toEqual([]);
  expect(openTabs()).toEqual(["terminal:term-1"]);
});

it.each([
  ["Close others", "onCloseOtherSurfaces", ["files"]],
  ["Close to the right", "onCloseSurfacesToRight", ["files"]],
  ["Close all", "onCloseAllSurfaces", []],
] as const)("%s asks once before it ends terminals", async (_label, action, left) => {
  state.sessions = ["term-1", "term-2"].map((id) => ({
    ...session(id),
    state: { summary: { shellId: "shell-" + id, label: "" } },
  }));
  const panel = useRightPanelStore.getState();
  panel.open(threadRef, "files");
  panel.openTerminal(threadRef, "term-1");
  panel.openTerminal(threadRef, "term-2");
  await show();
  state.sent.length = 0;
  const close = () => act(async () => state.tabs[action]({ id: "files", kind: "files" }));
  const ended = () => state.sent.flatMap((input) => ("deleteHistory" in input ? [input] : []));

  state.confirm.mockReset().mockResolvedValue(false);
  await close();
  expect(state.confirm).toHaveBeenCalledOnce();
  expect(state.confirm.mock.calls[0]![0]).toContain("Close 2 terminals?");
  expect(openTabs()).toEqual(["files", "terminal:term-1", "terminal:term-2"]);
  expect(ended()).toEqual([]);

  state.confirm.mockResolvedValue(true);
  await close();
  expect(openTabs()).toEqual(left);
  expect(ended()).toMatchObject([
    { terminalId: "term-1", expectedShellId: "shell-term-1" },
    { terminalId: "term-2", expectedShellId: "shell-term-2" },
  ]);
});

it("Close others asks nothing when no terminal goes", async () => {
  const panel = useRightPanelStore.getState();
  panel.openTerminal(threadRef, "term-1");
  panel.open(threadRef, "files");
  await show();
  state.confirm.mockReset().mockResolvedValue(true);
  await act(async () =>
    state.tabs.onCloseOtherSurfaces(
      useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]!.surfaces[0]!,
    ),
  );
  expect(state.confirm).not.toHaveBeenCalled();
  expect(openTabs()).toEqual(["terminal:term-1"]);
});

it("Changes returns from a single turn to this checkout's comparison", async () => {
  const other = scopeThreadRef(EnvironmentId.make("other"), thread.id);
  const diffs = useDiffPanelStore.getState();
  diffs.selectLatestTurn(other);
  diffs.selectBranchBaseRef(threadRef, "base");
  diffs.selectTurn(threadRef, RunId.make("earlier"), "orchard.txt");
  useRightPanelStore.getState().open(threadRef, "diff");
  await show();
  await act(async () => state.panel.onOpenChanges());
  expect(openTabs()).toEqual(["diff"]);
  const { byThreadKey } = useDiffPanelStore.getState();
  expect(selectThreadDiffPanelSelection(byThreadKey, threadRef)).toEqual({
    kind: "branch",
    baseRef: "base",
  });
  expect(selectThreadDiffPanelSelection(byThreadKey, other)).toEqual({ kind: "latest" });
});

it("keeps the saved browser tabs until the computer's settings say who has them", async () => {
  useRightPanelStore.getState().openBrowser(threadRef, "tab-1");
  useRightPanelStore.getState().openBrowser(threadRef, "tab-2");
  const saved = useRightPanelStore.getState().byThreadKey;
  await show();
  expect(useRightPanelStore.getState().byThreadKey).toEqual(saved);

  // The computer still has the first one.
  state.config = {};
  await show();
  expect(useRightPanelStore.getState().byThreadKey).toEqual(saved);
  await act(async () =>
    reconcilePreviewServerSessions(threadRef, {
      sessions: [
        {
          threadId: thread.id,
          tabId: "tab-1",
          navStatus: { _tag: "Idle" },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-12-25T08:00:00.000Z",
        },
      ],
      serverEpoch: "epoch",
      revision: 1,
    }),
  );
  expect(openTabs()).toEqual(["browser:tab-1"]);
  expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]!.isOpen).toBe(true);
});

it("a held shortcut settles one chat and opens one terminal", async () => {
  const environment = {
    environmentId: thread.environmentId,
    label: "This Mac",
    connection: { phase: "connected" },
    serverConfig: {
      environment: { capabilities: { threadSettlement: true } },
      settings: DEFAULT_SERVER_SETTINGS,
      keybindings: [],
      providers: [],
    },
  };
  state.environments = { isReady: true, environments: [environment] };
  state.sessions = [];
  const settled = vi.fn();
  const forget = registerSettleAndAdvance(settled);
  const press = async (key: string, options: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", {
      key,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
      ...options,
    });
    await act(async () => void document.body.dispatchEvent(event));
    return event;
  };
  await show();
  await press("S", { shiftKey: true });
  const repeated = await press("S", { shiftKey: true, repeat: true });
  expect(settled).toHaveBeenCalledOnce();
  // Taken all the same, so the browser does not act on it either.
  expect(repeated.defaultPrevented).toBe(true);

  const isOpen = () =>
    Object.values(useTerminalUiStateStore.getState().terminalUiStateByThreadKey)[0]?.terminalOpen;
  await press("j", {});
  await press("j", { repeat: true });
  expect(isOpen()).toBe(true);
  await press("j", {});
  expect(isOpen()).toBe(false);
  forget();
});

it.each(["open", "write"] as const)(
  "says whether the command left when terminal %s is interrupted",
  async (step) => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("notice");
    try {
      state.sessions = [];
      state.interruptScript = step;
      await startAction();
      expect(state.sent.filter((input) => input?.data)).toHaveLength(step === "write" ? 1 : 0);
      expect(add).toHaveBeenCalledTimes(1);
      expect(add.mock.calls[0]![0]).toMatchObject(
        step === "write"
          ? { type: "warning", description: expect.stringMatching(/check the terminal/i) }
          : { type: "error", title: "The command was not sent" },
      );
    } finally {
      add.mockRestore();
    }
  },
);

it("warns once to check both the action and its shortcut after an unanswered delete", async () => {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("notice");
  try {
    await show();
    state.interruptScript = "delete";
    await act(async () => {
      await state.panel.onDeleteProjectScript("test");
    });
    expect(add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "warning",
        description: expect.stringMatching(/actions.*shortcut/i),
      }),
    );
  } finally {
    add.mockRestore();
  }
});
