import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { KnownTerminalSession } from "@t3tools/client-runtime/state/terminal";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useEffect, useMemo } from "react";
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

function View({ listedIds, shellId }: { listedIds: string[] | null; shellId?: string }) {
  const sessions = useMemo(
    () =>
      listedIds?.map(
        (terminalId) =>
          ({
            target: { ...THREAD_REF, terminalId },
            state: { summary: { terminalId, shellId: shellId && `${terminalId}/${shellId}` } },
          }) as unknown as KnownTerminalSession,
      ) ?? null,
    [listedIds, shellId],
  );
  useForgetClosedTerminalIds(THREAD_REF, sessions);
  return listedIds === null ? null : <Drawer listedIds={listedIds} />;
}

const NO_PANEL_IDS = new Set<string>();
/** The drawer of a chat: its tabs follow the terminals the server lists. */
function Tabs({
  sessions,
  serverStart,
}: {
  sessions: ReadonlyArray<KnownTerminalSession> | null;
  serverStart: string | null;
}) {
  const { terminalIds } = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, THREAD_REF),
  );
  useReconcileTerminalIds(THREAD_REF, sessions, serverStart, terminalIds, NO_PANEL_IDS);
  return null;
}
const show = (props: Parameters<typeof Tabs>[0]) => {
  if (renderer) renderer.update(<Tabs {...props} />);
  else renderer = create(<Tabs {...props} />);
};
/**
 * What a server start says of its terminals: each stays the same object until it changes or the
 * connection was gone. An older server does not say which start it is.
 */
const server = (serverStart: string | null = null) => {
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
      show({ sessions, serverStart });
    });
};

let renderer: ReactTestRenderer;
const list = (listedIds: string[] | null, shellId?: string) =>
  act(async () => {
    const view = <View listedIds={listedIds} {...(shellId ? { shellId } : {})} />;
    if (renderer) renderer.update(view);
    else renderer = create(view);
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

it("shows the shell another device started in place of the one closed here", async () => {
  await list(["term-1", "term-2"], "first");
  await act(async () => useTerminalUiStateStore.getState().closeTerminal(THREAD_REF, "term-2"));
  await list(["term-1", "term-2"], "first");
  expect(tabs()).toEqual(["term-1"]);
  // The server leaves it running, as the close named the shell before. It must not run unseen.
  await list(["term-1", "term-2"], "second");
  expect(tabs()).toEqual(["term-1", "term-2"]);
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
  // Closed on another device while this window watched.
  await before("term-1", "term-2");
  expect(tabs()).toEqual(["term-1", "term-2"]);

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

it("drops a tab closed on another device while this window was away, but not after a restart", async () => {
  await server("start-1")("term-1", "term-2");
  // The same server after a gap in the connection: it sends every terminal anew.
  await act(async () => show({ sessions: null, serverStart: null }));
  await server("start-1")("term-1");
  expect(tabs()).toEqual(["term-1"]);

  // Opened here a moment ago and not listed yet.
  await act(async () => useTerminalUiStateStore.getState().newTerminal(THREAD_REF, "term-2"));
  await server("start-1")("term-1");
  expect(tabs()).toEqual(["term-1", "term-2"]);

  await server("start-2")();
  expect(tabs()).toEqual(["term-1", "term-2"]);
  await server("start-2")("term-1");
  await server("start-2")();
  expect(tabs()).toEqual(["term-2"]);
});

it("closes the drawer when its last terminal was closed on another device", async () => {
  await server("start-1")("term-1");
  await act(async () => {
    useTerminalUiStateStore.getState().setTerminalHeight(THREAD_REF, 333);
    useTerminalUiStateStore.getState().setTerminalOpen(THREAD_REF, true);
  });
  await server("start-1")();
  expect(
    selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      THREAD_REF,
    ),
  ).toMatchObject({ terminalIds: [], terminalOpen: false, terminalHeight: 333 });
});
