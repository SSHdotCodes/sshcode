import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { KnownTerminalSession } from "@t3tools/client-runtime/state/terminal";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useEffect } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  selectThreadTerminalUiState,
  useForgetClosedTerminalIds,
  useReconcileTerminalIds,
  useTerminalUiStateStore,
} from "./terminalUiStateStore";

const THREAD_REF = scopeThreadRef(EnvironmentId.make("tower"), ThreadId.make("thread-1"));

/** The chat view: its drawer takes over what the server lists, then the view looks at it too. */
function Drawer({ listedIds }: { listedIds: string[] }) {
  const reconcile = useTerminalUiStateStore((state) => state.reconcileTerminalIds);
  useEffect(() => reconcile(THREAD_REF, listedIds), [listedIds, reconcile]);
  return null;
}

function View({ listedIds }: { listedIds: string[] | null }) {
  useForgetClosedTerminalIds(THREAD_REF, listedIds);
  return listedIds === null ? null : <Drawer listedIds={listedIds} />;
}

const NO_PANEL_IDS = new Set<string>();
/** The drawer of a chat: its tabs follow the terminals the server lists. */
function Tabs({ sessions }: { sessions: ReadonlyArray<KnownTerminalSession> }) {
  const { terminalIds } = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, THREAD_REF),
  );
  useReconcileTerminalIds(THREAD_REF, sessions, terminalIds, NO_PANEL_IDS);
  return null;
}
/** What a server start says of its terminals: each stays the same object until it changes. */
const server = () => {
  const known = new Map<string, KnownTerminalSession>();
  return (...ids: string[]) =>
    act(async () => {
      const sessions = ids.map((terminalId) => {
        if (!known.has(terminalId)) {
          known.set(terminalId, {
            target: { ...THREAD_REF, terminalId },
            state: { summary: { terminalId } },
          } as unknown as KnownTerminalSession);
        }
        return known.get(terminalId)!;
      });
      if (renderer) renderer.update(<Tabs sessions={sessions} />);
      else renderer = create(<Tabs sessions={sessions} />);
    });
};

let renderer: ReactTestRenderer;
const list = (listedIds: string[] | null) =>
  act(async () => {
    if (renderer) renderer.update(<View listedIds={listedIds} />);
    else renderer = create(<View listedIds={listedIds} />);
  });
const tabs = () =>
  selectThreadTerminalUiState(
    useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
    THREAD_REF,
  ).terminalIds;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useTerminalUiStateStore.setState({
    terminalUiStateByThreadKey: {},
    suppressedTerminalIdsByThreadKey: {},
  });
});

afterEach(async () => {
  await act(async () => renderer.unmount());
  renderer = undefined as never;
  vi.unstubAllGlobals();
});

it("shows a terminal opened on another device under a number closed here", async () => {
  await list(["term-1", "term-2"]);
  await act(async () => useTerminalUiStateStore.getState().closeTerminal(THREAD_REF, "term-2"));
  // The server still lists it while it exits, and the connection may drop in between.
  await list(["term-1", "term-2"]);
  expect(tabs()).toEqual(["term-1"]);
  await list(null);
  await list(["term-1"]);

  await list(["term-1", "term-2"]);
  expect(tabs()).toEqual(["term-1", "term-2"]);
  expect(
    useTerminalUiStateStore.getState().suppressedTerminalIdsByThreadKey[
      scopedThreadKey(THREAD_REF)
    ],
  ).toBeUndefined();
});

it("keeps a terminal hidden that was closed before the server listed it", async () => {
  await list(["term-1"]);
  await act(async () => {
    useTerminalUiStateStore.getState().newTerminal(THREAD_REF, "term-2");
    useTerminalUiStateStore.getState().closeTerminal(THREAD_REF, "term-2");
  });
  await list(["term-1"]);
  await list(["term-1", "term-2"]);
  expect(tabs()).toEqual(["term-1"]);
});

it("keeps a tab not opened since a restart when another device opens a terminal", async () => {
  const before = server();
  await before("term-1", "term-2", "term-3");
  // Closed on another device while this window watched: it goes with the next change.
  await before("term-1", "term-2");

  const restarted = server();
  await restarted();
  await restarted("term-1");
  await restarted("term-1", "term-4");
  expect(tabs()).toEqual(["term-1", "term-4", "term-2"]);
  // The tab here is opened again: the same one, not another.
  await restarted("term-1", "term-2", "term-4");
  expect(tabs().toSorted()).toEqual(["term-1", "term-2", "term-4"]);

  await restarted("term-1", "term-4");
  await restarted("term-1", "term-4", "term-5");
  expect(tabs()).toEqual(["term-1", "term-4", "term-5"]);
});
