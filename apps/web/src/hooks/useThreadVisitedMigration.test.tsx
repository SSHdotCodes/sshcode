// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  threads: [] as Array<{
    environmentId: EnvironmentId;
    id: ThreadId;
    lastVisitedAt: string | null | undefined;
  }>,
  visit: vi.fn(async () => ({ _tag: "Success" as const, value: { sequence: 1 } })),
}));

vi.mock("../state/entities", () => ({
  useThreadShells: () => state.threads,
}));

vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: () => state.visit,
}));

import { useUiStateStore } from "../uiStateStore";
import { useThreadVisitedMigration } from "./useThreadVisitedMigration";

function Probe() {
  useThreadVisitedMigration();
  return null;
}

describe("useThreadVisitedMigration", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    state.threads = [];
    state.visit.mockClear();
    useUiStateStore.setState({ threadLastVisitedAtById: {} });
    host = document.createElement("div");
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it("does not overwrite another device's mark-unread with stale browser localStorage on reload", () => {
    const environmentId = EnvironmentId.make("mac");
    const threadId = ThreadId.make("thread-marked-unread");
    const threadKey = `${environmentId}:${threadId}`;
    useUiStateStore.setState({
      threadLastVisitedAtById: {
        [threadKey]: "2026-12-20T12:00:00.000Z",
      },
    });
    // Server already tracks visits and rewound lastVisitedAt after another device marked unread.
    state.threads = [
      {
        environmentId,
        id: threadId,
        lastVisitedAt: "2026-12-20T11:59:59.999Z",
      },
    ];

    act(() => root.render(<Probe />));

    expect(state.visit).not.toHaveBeenCalled();
    expect(useUiStateStore.getState().threadLastVisitedAtById[threadKey]).toBeUndefined();
  });

  it("migrates a local visit once when the server has never recorded a visit for the thread", async () => {
    const environmentId = EnvironmentId.make("mac");
    const threadId = ThreadId.make("thread-unmigrated");
    const threadKey = `${environmentId}:${threadId}`;
    useUiStateStore.setState({
      threadLastVisitedAtById: {
        [threadKey]: "2026-12-20T12:00:00.000Z",
      },
    });
    state.threads = [
      {
        environmentId,
        id: threadId,
        lastVisitedAt: null,
      },
    ];

    act(() => root.render(<Probe />));
    await act(async () => {
      await Promise.resolve();
    });

    expect(state.visit).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { threadId, visitedAt: "2026-12-20T12:00:00.000Z" },
    });
    expect(useUiStateStore.getState().threadLastVisitedAtById[threadKey]).toBeUndefined();
  });

  it("does not keep retrying while the computer cannot be reached", async () => {
    const environmentId = EnvironmentId.make("mac");
    const ids = [ThreadId.make("offline-a"), ThreadId.make("offline-b")];
    const visitedAt = "2026-12-20T12:00:00.000Z";
    const setVisited = (id: ThreadId, lastVisitedAt: string | null) => {
      state.threads = state.threads.map((thread) =>
        thread.id === id ? { ...thread, lastVisitedAt } : thread,
      );
      root.render(<Probe />);
    };
    useUiStateStore.setState({
      threadLastVisitedAtById: Object.fromEntries(
        ids.map((id) => [`${environmentId}:${id}`, visitedAt]),
      ),
    });
    state.threads = ids.map((id) => ({ environmentId, id, lastVisitedAt: null }));
    // The command shows the visit at once and takes it back when it fails.
    state.visit.mockImplementation((async (request: { input: { threadId: ThreadId } }) => {
      const id = request.input.threadId;
      if (state.visit.mock.calls.length > 50) return { _tag: "Failure" };
      setVisited(id, visitedAt);
      await Promise.resolve();
      setVisited(id, null);
      return { _tag: "Failure" };
    }) as never);

    await act(async () => root.render(<Probe />));
    for (let i = 0; i < 20; i += 1) await act(async () => Promise.resolve());

    expect(state.visit).toHaveBeenCalledTimes(2);
    expect(Object.keys(useUiStateStore.getState().threadLastVisitedAtById)).toHaveLength(2);
  });
});
