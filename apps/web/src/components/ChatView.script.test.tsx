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
import { AsyncResult } from "effect/reactivity";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { selectThreadDiffPanelSelection, useDiffPanelStore } from "../diffPanelStore";
import { reconcilePreviewServerSessions } from "../previewStateStore";
import { useRightPanelStore } from "../rightPanelStore";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { registerSettleAndAdvance } from "../settleAndAdvance";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { makeThreadFixture } from "../test-fixtures";
import ChatView from "./ChatView";
import type { RightPanelTabs } from "./RightPanelTabs";

const thread = makeThreadFixture();
const threadRef = scopeThreadRef(thread.environmentId, thread.id);
const bootstrap = { shell: thread, detailRef: null };
const project = {
  id: thread.projectId,
  environmentId: thread.environmentId,
  title: "Project",
  workspaceRoot: "/work/project",
  scripts: [],
};
const state = vi.hoisted(() => ({
  sent: [] as Array<{ readonly terminalId?: string; readonly data?: string }>,
  sessions: [] as ReadonlyArray<unknown>,
  panel: null as unknown as {
    readonly onRunProjectScript: (script: ProjectScript) => void;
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
    return AsyncResult.success({});
  },
}));
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./chat/ChatComposer", () => ({ ChatComposer: () => null }));
vi.mock("./RightPanelTabs", () => ({
  RightPanelTabs: (props: typeof state.tabs) => {
    state.tabs = props;
    return null;
  },
}));
vi.mock("~/localApi", async (load) => ({
  ...(await load<typeof import("~/localApi")>()),
  readLocalApi: () => ({ dialogs: { confirm: state.confirm } }),
}));
vi.mock("./LazyThreadTerminalDrawer", () => ({ default: () => null }));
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
  useTerminalUiStateStore.setState({ terminalUiStateByThreadKey: {} });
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
async function runAction() {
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
  const typed = state.sent.find((input) => input.data !== undefined)!;
  expect(typed.data).toBe("pnpm test\r");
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

const openTabs = () =>
  useRightPanelStore
    .getState()
    .byThreadKey[scopedThreadKey(threadRef)]?.surfaces.map((surface) => surface.id) ?? [];

it.each([
  ["Close others", "onCloseOtherSurfaces", ["files"]],
  ["Close to the right", "onCloseSurfacesToRight", ["files"]],
  ["Close all", "onCloseAllSurfaces", []],
] as const)("%s asks once before it ends terminals", async (_label, action, left) => {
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
  expect(ended()).toMatchObject([{ terminalId: "term-1" }, { terminalId: "term-2" }]);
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
