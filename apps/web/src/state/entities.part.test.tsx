// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act, memo } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../test-fixtures";
import {
  useAttentionThreadShells,
  useSidebarRowThread,
  useThreadBootstrap,
  useThreadShellPart,
} from "./entities";
import { environmentThreadShells } from "./threads";

const checkout = (thread: EnvironmentThreadShell) => ({ id: thread.id, branch: thread.branch });

it("updates a working row's preview independently and rebuilds the list for a question or rename", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const runId = RunId.make("active");
  const base = makeThreadFixture();
  const thread = makeThreadFixture({
    runtime: {
      status: "running",
      activeRunId: runId,
      providerInstanceId: base.providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: base.createdAt,
    },
    latestRun: {
      status: "running",
      runId,
      requestedAt: base.createdAt,
      startedAt: base.createdAt,
      completedAt: null,
      assistantMessageId: null,
    },
  });
  const row = Atom.make<EnvironmentThreadShell>(thread);
  const other = makeThreadFixture({
    id: ThreadId.make("other"),
    runtime: thread.runtime,
    latestRun: thread.latestRun,
  });
  const otherRow = Atom.make<EnvironmentThreadShell>(other);
  const list = Atom.make((get) => [get(row), get(otherRow)]);
  using _row = vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(row);
  const { attentionThreadShellsAtom } = environmentThreadShells;
  const registry = AtomRegistry.make();
  const node = document.createElement("div");
  const root = createRoot(node);
  let draws = 0;
  let rowDraws = 0;
  const Row = memo(function Row({ listed }: { listed: EnvironmentThreadShell }) {
    rowDraws++;
    return useSidebarRowThread(listed, true).source.replyPreview ?? "";
  });
  function List() {
    draws++;
    const [first, second] = useAttentionThreadShells(true);
    return first ? (
      <>
        {first.title}
        {first.hasPendingUserInput ? "?" : ""}
        <Row listed={first} />
        {second?.hasPendingUserInput ? "Other chat needs input" : ""}
      </>
    ) : null;
  }
  try {
    Object.assign(environmentThreadShells, { attentionThreadShellsAtom: list });
    act(() =>
      root.render(
        <RegistryContext value={registry}>
          <List />
        </RegistryContext>,
      ),
    );
    const before = draws;
    // The list keeps its original rows, but the next step in a different chat should
    // not have to inspect this one again just because both chats have made progress.
    const readTitle = vi.fn(() => other.title);
    act(() =>
      registry.set(otherRow, {
        ...other,
        get title() {
          return readTitle();
        },
        source: { ...other.source, replyPreview: "Thinking" },
      }),
    );
    readTitle.mockClear();
    const visited = {
      ...thread,
      lastVisitedAt: "2026-01-02T00:10:30.000Z",
      source: { ...thread.source, lastVisitedAt: DateTime.makeUnsafe("2026-01-02T00:10:30.000Z") },
    };
    act(() => registry.set(row, visited));
    expect(draws).toBe(before);
    const progress = {
      ...visited,
      visibleItemCount: 4,
      source: { ...visited.source, replyPreview: "Reading", visibleItemCount: 4 },
    };
    act(() => registry.set(row, progress));
    expect(readTitle).not.toHaveBeenCalled();
    expect(node.textContent).toBe(thread.title + "Reading");
    expect(draws).toBe(before);
    // The first row already drew the new preview. Updating the list for a
    // question in a different chat should leave that row alone.
    const afterPreview = rowDraws;
    act(() => registry.set(otherRow, { ...other, hasPendingUserInput: true }));
    expect(node.textContent).toBe(thread.title + "ReadingOther chat needs input");
    expect(rowDraws).toBe(afterPreview);
    act(() => registry.set(otherRow, other));
    expect(rowDraws).toBe(afterPreview);
    act(() => registry.set(row, { ...progress, hasPendingUserInput: true }));
    expect(node.textContent).toBe(thread.title + "?Reading");
    act(() => registry.set(row, { ...progress, title: "Renamed" }));
    expect(node.textContent).toBe("RenamedReading");
  } finally {
    act(() => root.unmount());
    registry.dispose();
    Object.assign(environmentThreadShells, { attentionThreadShellsAtom });
    vi.unstubAllGlobals();
  }
});

it("redraws the reader of a chat's branch for a new branch, not for the chat's progress", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const thread = { ...makeThreadFixture(), branch: "main" };
  const ref = { environmentId: thread.environmentId, threadId: thread.id };
  const row = Atom.make<EnvironmentThreadShell | null>(thread);
  using _row = vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(row);
  const registry = AtomRegistry.make();
  const node = document.createElement("div");
  const root = createRoot(node);
  let draws = 0;
  function Branch() {
    draws++;
    // A new ref object on every draw, as most callers pass.
    return useThreadShellPart({ ...ref }, checkout)?.branch ?? "none";
  }
  try {
    act(() =>
      root.render(
        <RegistryContext value={registry}>
          <Branch />
        </RegistryContext>,
      ),
    );
    expect(node.textContent).toBe("main");
    const before = draws;
    act(() => registry.set(row, { ...thread, itemCount: thread.itemCount + 1 }));
    expect(draws).toBe(before);
    act(() => registry.set(row, { ...thread, branch: "fix" }));
    expect(node.textContent).toBe("fix");
    act(() => registry.set(row, null));
    expect(node.textContent).toBe("none");
  } finally {
    act(() => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});

it("redraws the open chat for what happens to it, not for each step of a working agent", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const base = makeThreadFixture();
  const at = (updatedAt: string, itemCount: number, status: "running" | "completed") => ({
    ...base,
    updatedAt,
    itemCount,
    runtime: {
      status,
      activeRunId: null,
      providerInstanceId: base.providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt,
    },
    source: { ...base.source, itemCount, replyPreview: `Step ${itemCount}` },
  });
  const row = Atom.make<EnvironmentThreadShell | null>(at("10:00", 1, "running"));
  using _row = vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(row);
  const registry = AtomRegistry.make();
  const node = document.createElement("div");
  const root = createRoot(node);
  let draws = 0;
  function OpenChat() {
    draws++;
    const { shell } = useThreadBootstrap(
      { environmentId: base.environmentId, threadId: base.id },
      { waitForShell: true },
    );
    return `${shell?.title} ${shell?.itemCount} ${shell?.updatedAt}`;
  }
  const show = (next: EnvironmentThreadShell) => act(() => registry.set(row, next));
  try {
    act(() =>
      root.render(
        <RegistryContext value={registry}>
          <OpenChat />
        </RegistryContext>,
      ),
    );
    const before = draws;
    show(at("10:01", 2, "running"));
    show(at("10:02", 3, "running"));
    expect(draws).toBe(before);
    const visited = {
      ...at("10:02", 3, "running"),
      lastVisitedAt: "2026-01-02T00:10:30.000Z",
      source: { ...base.source, lastVisitedAt: DateTime.makeUnsafe("2026-01-02T00:10:30.000Z") },
    };
    show(visited);
    expect(draws).toBe(before);
    // A visit can dismiss the wake mark even before a working chat finishes.
    const woke = { ...visited, snoozedUntil: "2026-01-02T00:10:31.000Z" };
    show(woke);
    const atWake = draws;
    show({ ...woke, lastVisitedAt: "2026-01-02T00:10:32.000Z" });
    expect(draws).toBeGreaterThan(atWake);
    show(at("10:02", 3, "running"));
    show({ ...at("10:03", 4, "running"), title: "Renamed" });
    expect(node.textContent).toBe("Renamed 4 10:03");
    // A chat at rest is always exact.
    show(at("10:04", 5, "completed"));
    show(at("10:05", 5, "completed"));
    expect(node.textContent).toBe(`${base.title} 5 10:05`);
  } finally {
    act(() => root.unmount());
    registry.dispose();
    vi.unstubAllGlobals();
  }
});
