// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { EnvironmentId, type ProjectEntry } from "@t3tools/contracts";
import { useEffect } from "react";
import { act, Activity, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { listEntries, mocks } = vi.hoisted(() => ({
  listEntries: vi.fn(),
  mocks: {
    reconnect: false,
    reachable: null as unknown as Atom.Writable<boolean>,
    connectedSession: null as unknown as Atom.Writable<number>,
  },
}));
vi.mock("~/connection/catalog", () => ({
  environmentCatalog: {
    sessionGenerationAtom: () => Atom.make((get) => get(mocks.connectedSession)),
  },
}));
vi.mock("~/state/projects", () => ({
  projectEnvironment: {
    listEntries: (request: unknown) =>
      mocks.reconnect
        ? Atom.make((get) =>
            get(mocks.reachable)
              ? AsyncResult.success({
                  entries: [{ path: "README.md", kind: "file" }],
                  truncated: false,
                })
              : AsyncResult.failure(Cause.fail(new Error("Environment is reconnecting."))),
          )
        : Atom.make(Effect.promise(() => listEntries(request))),
  },
}));

import { useDirectoryEntries } from "./useDirectoryEntries";

function setup() {
  mocks.reconnect = false;
  mocks.reachable = Atom.make(false);
  mocks.connectedSession = Atom.make(1);
  let view!: ReturnType<typeof useDirectoryEntries>;
  const calls: Array<{ path: string; resolve: (entries: readonly ProjectEntry[]) => void }> = [];
  let activeQueries = 0;
  let peakQueries = 0;
  function HookProbe() {
    const result = useDirectoryEntries(EnvironmentId.make("files-test"), "/workspace");
    useEffect(() => {
      view = result;
    });
    return null;
  }

  async function settle(index: number, entries: readonly ProjectEntry[] = []) {
    await act(async () => calls[index]!.resolve(entries));
  }

  listEntries.mockReset().mockImplementation((request) => {
    activeQueries++;
    peakQueries = Math.max(peakQueries, activeQueries);
    return new Promise((resolve) => {
      calls.push({
        path: request.input.directoryPath,
        resolve: (entries) => {
          activeQueries--;
          resolve({ entries });
        },
      });
    });
  });
  return {
    Probe: () => (
      <RegistryContext.Provider value={appAtomRegistry}>
        <HookProbe />
      </RegistryContext.Provider>
    ),
    settle,
    calls,
    get view() {
      return view;
    },
    get activeQueries() {
      return activeQueries;
    },
    resetPeakQueries() {
      peakQueries = activeQueries;
    },
    get peakQueries() {
      return peakQueries;
    },
  };
}

it("lists a name once when two names on disk arrive as the same one", async () => {
  const state = setup();
  await using _screen = await render(<state.Probe />, { router: false });
  // "art" and " art", or two names that are not valid text. The tree throws on a second one.
  const art = { path: "art", kind: "directory" } as const;
  await state.settle(0, [art, art, { path: "\uFFFD.txt", kind: "file" }]);
  await act(async () => void state.view.load("art"));
  await state.settle(1, [{ path: "art/a.txt", kind: "file" }]);
  expect(state.view.entries.map((entry) => entry.path)).toEqual(["art", "art/a.txt", "\uFFFD.txt"]);
});

it("coalesces 20 overlapping refreshes", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using _screen = await render(<state.Probe />, { router: false });
  await state.settle(0);
  await act(async () => {
    for (let index = 0; index < 20; index++) state.view.refresh();
  });
  for (let index = 1; index < state.calls.length; index++) await state.settle(index);
  expect(state.calls).toHaveLength(3); // Initial load, active refresh, one final rescan.
  expect(state.view.isPending).toBe(false);
});

it("rescans mutations during both the initial listing and the follow-up", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using _screen = await render(<state.Probe />, { router: false });
  await act(async () => state.view.refresh());
  await state.settle(0);
  expect(state.calls).toHaveLength(2);
  await act(async () => {
    state.view.refresh();
    state.view.refresh();
  });
  await state.settle(1);
  expect(state.calls).toHaveLength(3);
  const entry = { path: "latest.txt", kind: "file" } as const;
  await state.settle(2, [entry]);
  expect(state.view.entries).toEqual([entry]);
  expect(state.view.isPending).toBe(false);
});

it("shares the follow-up promise and does not resolve callers before the final listing", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using _screen = await render(<state.Probe />, { router: false });
  let completed = false;
  const first = state.view.load("", true);
  const second = state.view.load("", true);
  expect(second).toBe(first);
  void first.then(() => {
    completed = true;
  });
  await state.settle(0);
  expect(completed).toBe(false);
  await state.settle(1);
  expect(completed).toBe(true);
});

it("retains the four-query concurrency bound across directories and refreshes", async () => {
  const folders = Array.from({ length: 8 }, (_, index) => ({
    path: `folder-${index}`,
    kind: "directory" as const,
  }));
  const state = setup();
  // The hook probe does not navigate.
  await using _screen = await render(<state.Probe />, { router: false });
  await state.settle(0, folders);
  await act(async () => {
    for (const folder of folders) void state.view.load(folder.path);
  });
  for (let index = 1; index < state.calls.length; index++) {
    await state.settle(index);
  }
  expect(state.activeQueries).toBe(0);
  const refreshStart = state.calls.length;
  state.resetPeakQueries();
  const refreshOnScreen = () => {
    state.view.refresh();
    for (const folder of folders) state.view.revalidate(folder.path);
  };
  await act(async () => refreshOnScreen());
  expect(state.peakQueries).toBe(4);
  expect(state.activeQueries).toBe(4);
  await act(async () => {
    for (let index = 0; index < 20; index++) refreshOnScreen();
  });
  for (let index = refreshStart; index < state.calls.length; index++) {
    await state.settle(index, state.calls[index]!.path === "" ? folders : []);
    expect(state.activeQueries).toBeLessThanOrEqual(4);
  }
  expect(state.peakQueries).toBe(4);
  expect(new Set(state.calls.map((call) => call.path)).size).toBe(9);
  for (const path of ["", ...folders.map((folder) => folder.path)]) {
    expect(state.calls.filter((call) => call.path === path).length).toBeLessThanOrEqual(3);
  }
  expect(state.view.isPending).toBe(false);
});

it("refreshes the root, and another folder only once one of its rows is on screen", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using _screen = await render(<state.Probe />, { router: false });
  const folders = ["src", "src/ui", "docs"].map((path) => ({ path, kind: "directory" as const }));
  const listing = (path: string) =>
    folders.filter((folder) => folder.path.slice(0, folder.path.lastIndexOf("/") + 1) === path);
  await state.settle(0, listing(""));
  await act(async () => {
    for (const folder of folders) void state.view.load(folder.path);
  });
  await state.settle(1, listing("src/"));
  await state.settle(2);
  await state.settle(3);

  await act(async () => {
    state.view.refresh();
    state.view.refresh();
  });
  expect(state.calls.slice(4).map((call) => call.path)).toEqual([""]);
  await act(async () => {
    state.view.revalidate("src/ui");
    state.view.revalidate("src/ui");
  });
  expect(state.calls.slice(4).map((call) => call.path)).toEqual(["", "src/ui", "src"]);
  await state.settle(4, listing(""));
  await state.settle(5);
  await state.settle(6, listing("src/"));
  await state.settle(7, listing(""));
  expect(state.calls).toHaveLength(8); // The second refresh reads the root once more; `docs` is never read.
  expect(state.view.entries.map((entry) => entry.path)).toEqual(["src", "src/ui", "docs"]);
  expect(state.view.isPending).toBe(false);
});

it("still shows the folder that was loading when its chat was hidden", async () => {
  const state = setup();
  const show = (mode: "visible" | "hidden") => (
    <Activity mode={mode}>
      <state.Probe />
    </Activity>
  );
  // The hook probe does not navigate.
  await using screen = await render(show("visible"), { router: false });
  await screen.rerender(show("hidden"));
  const entry = { path: "README.md", kind: "file" } as const;
  await state.settle(0, [entry]);
  await screen.rerender(show("visible"));
  expect(state.view.ready).toBe(true);
  expect(state.view.entries).toEqual([entry]);
  expect(state.view.isPending).toBe(false);
});

it("does not start a queued follow-up after unmount", async () => {
  const state = setup();
  // The hook probe does not navigate.
  await using screen = await render(<state.Probe />, { router: false });
  await act(async () => state.view.refresh());
  await screen.unmount();
  await state.settle(0);
  expect(state.calls).toHaveLength(1);
});

async function render(element: ReactNode, _options?: { router: boolean }) {
  const container = document.createElement("div");
  const root = createRoot(container);
  let mounted = true;
  const unmount = async () => {
    if (mounted) {
      mounted = false;
      await act(() => root.unmount());
    }
  };
  await act(() => root.render(element));
  const rerender = (next: ReactNode) => act(() => root.render(next));
  return { rerender, unmount, [Symbol.asyncDispose]: unmount };
}

it("finds outside edits in an open tree and rests behind another window or chat", async () => {
  const state = setup();
  const show = (mode: "visible" | "hidden") => (
    <Activity mode={mode}>
      <state.Probe />
    </Activity>
  );
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  try {
    await using screen = await render(show("visible"));
    await state.settle(0);
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(state.calls).toHaveLength(2);
    expect(state.view.isPending).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(state.calls).toHaveLength(2);
    const entry = { path: "from-outside.txt", kind: "file" } as const;
    await state.settle(1, [entry]);
    expect(state.view.entries).toEqual([entry]);

    focused.mockReturnValue(false);
    window.dispatchEvent(new Event("blur"));
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(state.calls).toHaveLength(2);
    focused.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(state.calls).toHaveLength(3);
    await state.settle(2);
    expect(state.view.entries).toEqual([]);
    await screen.rerender(show("hidden"));
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(state.calls).toHaveLength(3);
    await screen.rerender(show("visible"));
    expect(state.calls).toHaveLength(4);
    expect(state.view.isPending).toBe(false);
    await state.settle(3, [entry]);
    expect(state.view.entries).toEqual([entry]);
  } finally {
    focused.mockRestore();
    vi.useRealTimers();
  }
});
