// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { environmentThreadShells } from "../../state/threads";
import { makeThreadFixture } from "../../test-fixtures";
import { useUiStateStore } from "../../uiStateStore";
import { ChatReadMark } from "./ChatReadMark";

const visits = vi.hoisted(() => [] as string[]);
vi.mock("../../state/use-atom-command", async (load) => ({
  ...(await load<typeof import("../../state/use-atom-command")>()),
  useAtomCommand: () => async (command: { input: { visitedAt: string } }) => {
    visits.push(command.input.visitedAt);
    return { _tag: "Success" };
  },
}));

const base = makeThreadFixture();
const threadRef = { environmentId: base.environmentId, threadId: base.id };
const time = (second: number) => new Date(Date.UTC(2026, 11, 24, 12, 0, second)).toISOString();
const ref = <T,>(current: T) => ({ current });
let marks: Omit<React.ComponentProps<typeof ChatReadMark>, "visible">;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  visits.length = 0;
  marks = {
    threadRef,
    loadMissing: false,
    connectionPhase: "connected",
    lastDispatchedVisitRef: ref<string | null>(null),
    lastVisitDispatchAtRef: ref(0),
    failedVisitRef: ref<string | null>(null),
    seenCompletedAtRef: ref<number | null>(null),
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function open(shell: EnvironmentThreadShell) {
  const row = Atom.make<EnvironmentThreadShell | null>(shell);
  vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(row);
  const registry = AtomRegistry.make();
  const root = createRoot(document.createElement("div"));
  const draw = (visible: boolean) =>
    act(() =>
      root.render(
        <RegistryContext value={registry}>
          <ChatReadMark {...marks} visible={visible} />
        </RegistryContext>,
      ),
    );
  return {
    draw,
    update: (next: EnvironmentThreadShell) => act(() => registry.set(row, next)),
    close: () => {
      act(() => root.unmount());
      registry.dispose();
    },
  };
}
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it("reads a working chat up to its newest step while it is on screen", async () => {
  const shell = { ...base, lastVisitedAt: time(0), updatedAt: time(1) };
  const chat = open(shell);
  await chat.draw(true);
  await wait(100);
  expect(visits).toEqual([time(1)]);
  // Steps come several times a second and share one later mark, for the newest of them.
  chat.update({ ...shell, updatedAt: time(2) });
  await wait(1_000);
  chat.update({ ...shell, updatedAt: time(3) });
  await wait(10_000);
  expect(visits).toEqual([time(1), time(3)]);
  // Out of view, new steps stay unread.
  await chat.draw(false);
  chat.update({ ...shell, updatedAt: time(4) });
  await wait(20_000);
  expect(visits).toHaveLength(2);
  chat.close();
});

it("keeps the read time here for a computer that does not", async () => {
  const { lastVisitedAt: _, ...shell } = base;
  const chat = open({ ...shell, updatedAt: time(1) });
  await chat.draw(true);
  chat.update({ ...shell, updatedAt: time(2) });
  expect(useUiStateStore.getState().threadLastVisitedAtById[scopedThreadKey(threadRef)]).toBe(
    time(2),
  );
  chat.close();
});
