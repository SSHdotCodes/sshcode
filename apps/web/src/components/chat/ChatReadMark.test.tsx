// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { MessageId, RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act, Activity, useContext } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ThreadVisitContext } from "../../hooks/useThreadVisitWatermark";
import { environmentThreadShells } from "../../state/threads";
import { makeThreadFixture } from "../../test-fixtures";
import { useUiStateStore } from "../../uiStateStore";
import { ChatReadMark, ChatVisit } from "./ChatReadMark";
import { KeptChatPane } from "./KeptChatPane";
import { decorateMessagesTimelineRows } from "./MessagesTimeline.logic";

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
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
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

it("leaves a finished reply unread behind another window until this window gets focus", async () => {
  const shell = { ...base, lastVisitedAt: time(0), updatedAt: time(1) };
  const chat = open(shell);
  const focus = (focused: boolean) =>
    act(() => {
      vi.mocked(document.hasFocus).mockReturnValue(focused);
      window.dispatchEvent(new Event(focused ? "focus" : "blur"));
    });
  try {
    await chat.draw(true);
    // Switch windows between drawing the chat and its first read receipt.
    await focus(false);
    await wait(100);
    chat.update({
      ...shell,
      updatedAt: time(2),
      latestRun: {
        runId: RunId.make("run"),
        status: "completed",
        requestedAt: time(0),
        startedAt: time(1),
        completedAt: time(2),
        assistantMessageId: null,
      },
    });
    await wait(20_000);
    expect(visits).toEqual([]);
    await focus(true);
    await wait(100);
    expect(visits).toEqual([time(2)]);
  } finally {
    chat.close();
  }
});

it("reads beside the browser only while its native window has focus", async () => {
  const shell = { ...base, lastVisitedAt: time(0), updatedAt: time(1) };
  const chat = open(shell);
  const webview = document.body.appendChild(document.createElement("webview"));
  webview.tabIndex = 0;
  webview.focus();
  vi.mocked(document.hasFocus).mockReturnValue(false);
  // Electron leaves the webview active and sends no DOM events on a window switch.
  let focused = true;
  const listeners = new Set<() => void>();
  vi.stubGlobal("desktopBridge", {
    windowFocus: {
      get: () => focused,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });
  const focus = (value: boolean) =>
    act(() => {
      focused = value;
      for (const notify of listeners) notify();
    });
  try {
    await chat.draw(true);
    await wait(100);
    expect(visits).toEqual([time(1)]);
    chat.update({ ...shell, updatedAt: time(2) });
    await focus(false);
    await wait(20_000);
    expect(visits).toEqual([time(1)]);
    await focus(true);
    await wait(100);
    expect(visits).toEqual([time(1), time(2)]);
  } finally {
    chat.close();
    webview.remove();
  }
});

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

it("reads a reply that ends on screen at once, so the Unread count never blinks", async () => {
  const shell = { ...base, lastVisitedAt: time(0), updatedAt: time(1) };
  const completed = (second: number) => ({
    ...shell,
    lastVisitedAt: time(1),
    updatedAt: time(second),
    latestRun: {
      runId: RunId.make("run"),
      status: "completed" as const,
      requestedAt: time(0),
      startedAt: time(1),
      completedAt: time(second),
      assistantMessageId: null,
    },
  });
  const chat = open(shell);
  try {
    await chat.draw(true);
    // A chat only passed through is not read, so the first mark waits until it was drawn.
    await wait(20);
    expect(visits).toEqual([]);
    await wait(80);
    expect(visits).toEqual([time(1)]);
    chat.update(completed(2));
    expect(visits).toEqual([time(1), time(2)]);
    await wait(20_000);
    expect(visits).toHaveLength(2);
  } finally {
    chat.close();
  }
});

it.each(["another chat", "another window"])(
  "marks what was on screen when the person turns to %s before the next mark is due",
  async (where) => {
    const shell = { ...base, lastVisitedAt: time(0), updatedAt: time(1) };
    const chat = open(shell);
    try {
      await chat.draw(true);
      await wait(100);
      chat.update({ ...shell, lastVisitedAt: time(1), updatedAt: time(2) });
      await wait(1_000);
      if (where === "another chat") await chat.draw(false);
      else
        await act(() => {
          vi.mocked(document.hasFocus).mockReturnValue(false);
          window.dispatchEvent(new Event("blur"));
        });
      expect(visits).toEqual([time(1), time(2)]);
      // What comes after that was not seen.
      chat.update({ ...shell, lastVisitedAt: time(2), updatedAt: time(3) });
      await wait(20_000);
      expect(visits).toHaveLength(2);
    } finally {
      chat.close();
    }
  },
);

it("keeps the last step read when another arrives just as the person leaves", async () => {
  const shell = { ...base, lastVisitedAt: time(0), updatedAt: time(1) };
  const chat = open(shell);
  try {
    await chat.draw(true);
    await wait(100);
    chat.update({ ...shell, lastVisitedAt: time(1), updatedAt: time(2) });
    await wait(1_000);
    chat.update({ ...shell, lastVisitedAt: time(1), updatedAt: time(3) });
    await wait(10);
    await chat.draw(false);
    await wait(10_000);
    expect(visits).toEqual([time(1), time(2)]);
  } finally {
    chat.close();
  }
});

it("does not read a working chat again that was marked unread before leaving it", async () => {
  const reply = {
    runId: RunId.make("run"),
    status: "completed" as const,
    requestedAt: time(0),
    startedAt: time(0),
    completedAt: time(1),
    assistantMessageId: null,
  };
  const shell = { ...base, lastVisitedAt: time(1), updatedAt: time(1), latestRun: reply };
  const chat = open(shell);
  try {
    await chat.draw(true);
    chat.update({ ...shell, updatedAt: time(2) });
    await wait(100);
    chat.update({ ...shell, lastVisitedAt: time(2), updatedAt: time(3) });
    await wait(1_000);
    const unread = new Date(Date.parse(time(1)) - 1).toISOString();
    chat.update({ ...shell, lastVisitedAt: unread, updatedAt: time(3) });
    await wait(1_000);
    await chat.draw(false);
    expect(visits).toEqual([time(2)]);
  } finally {
    chat.close();
  }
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

it("refreshes the unread boundary on return without redrawing the rest of the chat", async () => {
  const row = Atom.make<EnvironmentThreadShell | null>({
    ...base,
    lastVisitedAt: time(0),
    updatedAt: time(2),
  });
  vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(row);
  const registry = AtomRegistry.make();
  const host = document.createElement("div");
  const root = createRoot(host);
  let renders = 0;
  function Chat() {
    renders++;
    return <Timeline />;
  }
  function Timeline() {
    const visit = useContext(ThreadVisitContext);
    return <span>{visit?.lastVisitedAt}</span>;
  }
  const chat = <Chat />;
  const show = (hidden: boolean) =>
    act(async () => {
      root.render(
        <RegistryContext value={registry}>
          <Activity mode={hidden ? "hidden" : "visible"}>
            <ChatVisit threadRef={threadRef} loadMissing={false} connectionPhase="connected" ready>
              {chat}
            </ChatVisit>
          </Activity>
        </RegistryContext>,
      );
    });
  try {
    await show(false);
    expect(host.textContent).toBe(time(0));
    await show(true);
    await wait(100);
    expect(visits).toEqual([]);
    registry.set(row, { ...base, lastVisitedAt: time(1), updatedAt: time(2) });
    await show(false);
    await wait(100);
    expect(visits).toEqual([time(2)]);
    expect(host.textContent).toBe(time(1));
    expect(renders).toBe(1);
  } finally {
    act(() => root.unmount());
    registry.dispose();
  }
});

function openKept(shell: EnvironmentThreadShell) {
  const row = Atom.make<EnvironmentThreadShell | null>(shell);
  vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(row);
  const registry = AtomRegistry.make();
  const host = document.createElement("div");
  const root = createRoot(host);
  function Timeline() {
    const visit = useContext(ThreadVisitContext);
    return <span>{visit?.lastVisitedAt}</span>;
  }
  const chat = (
    <ChatVisit threadRef={threadRef} loadMissing={false} connectionPhase="connected" ready>
      <Timeline />
    </ChatVisit>
  );
  const show = (hidden: boolean) =>
    act(async () => {
      root.render(
        <RegistryContext value={registry}>
          <KeptChatPane hidden={hidden}>{chat}</KeptChatPane>
        </RegistryContext>,
      );
    });
  return {
    show,
    visit: () => host.textContent,
    update: (next: EnvironmentThreadShell) => registry.set(row, next),
    close() {
      act(() => root.unmount());
      registry.dispose();
      useUiStateStore.getState().clearThreadVisited(scopedThreadKey(threadRef));
    },
  };
}

it.each(["Mark as unread", "read on another device", "local Mark as unread"])(
  "uses the read mark on return to a kept chat after %s",
  async (action) => {
    const local = action === "local Mark as unread";
    const read = action === "read on another device";
    const key = scopedThreadKey(threadRef);
    const completed = time(2);
    const unread = new Date(Date.parse(completed) - 1).toISOString();
    const { lastVisitedAt: _, ...shell } = base;
    const chat = openKept({
      ...shell,
      updatedAt: completed,
      ...(local ? {} : { lastVisitedAt: read ? unread : completed }),
    });
    try {
      if (local) useUiStateStore.getState().markThreadVisited(key, completed);
      await chat.show(false);
      expect(chat.visit()).toBe(read ? unread : completed);
      await chat.show(true);
      if (local) useUiStateStore.getState().markThreadUnread(key, completed);
      else
        chat.update({
          ...shell,
          updatedAt: completed,
          lastVisitedAt: read ? completed : unread,
        });
      await chat.show(false);
      await wait(100);
      expect(chat.visit()).toBe(read ? completed : unread);
      expect(visits).toEqual(read || local ? [] : [completed]);
    } finally {
      chat.close();
    }
  },
);

it.each([
  { source: "server", next: null },
  { source: "local", next: null },
  // The mark goes to the last finished turn, not to the one that began after it.
  { source: "server", next: "running" },
  { source: "server", next: "interrupted" },
] as const)(
  "shows New for a $source mark before completion and reads the reply on return (next turn: $next)",
  async ({ source, next }) => {
    const local = source === "local";
    const key = scopedThreadKey(threadRef);
    const completedAt = time(3);
    const replyAt = time(2);
    const { lastVisitedAt: _, ...thread } = base;
    const done = {
      status: "completed" as const,
      requestedAt: time(0),
      startedAt: time(1),
      completedAt,
      runId: RunId.make("done"),
      assistantMessageId: MessageId.make("answer"),
    };
    const shell = {
      ...thread,
      updatedAt: completedAt,
      latestRun:
        next === null
          ? done
          : {
              status: next,
              requestedAt: completedAt,
              startedAt: completedAt,
              completedAt: null,
              runId: RunId.make("next"),
              assistantMessageId: null,
            },
    };
    const at = (iso: string) => DateTime.makeUnsafe(iso);
    const runs = [
      { id: done.runId, status: "completed", startedAt: at(time(1)), completedAt: at(completedAt) },
      ...(next === null
        ? []
        : [{ id: "next", status: next, startedAt: at(completedAt), completedAt: null }]),
    ];
    if (local) useUiStateStore.getState().markThreadVisited(key, completedAt);
    const chat = openKept({ ...shell, ...(local ? {} : { lastVisitedAt: completedAt }) });
    try {
      await chat.show(false);
      await chat.show(true);
      if (local) useUiStateStore.getState().markThreadUnread(key, completedAt);
      else
        chat.update({
          ...shell,
          lastVisitedAt: new Date(Date.parse(completedAt) - 1).toISOString(),
        });
      await chat.show(false);
      await wait(100);
      const [answer] = decorateMessagesTimelineRows(
        [
          {
            kind: "message",
            id: "answer",
            createdAt: replyAt,
            message: {
              id: done.assistantMessageId,
              role: "assistant",
              text: "Done",
              createdAt: replyAt,
              updatedAt: replyAt,
              runId: done.runId,
              streaming: false,
            },
            durationStart: time(1),
            showAssistantMeta: true,
            showAssistantCopyButton: true,
            assistantCopyStreaming: false,
          },
        ],
        {
          now: new Date(time(4)),
          openedAt: time(4),
          lastVisitedAt: chat.visit(),
          discord: true,
          runs,
        },
      );
      expect.soft(answer?.unreadDivider).toBe(true);
      if (local) expect(useUiStateStore.getState().threadLastVisitedAtById[key]).toBe(completedAt);
      else expect(visits).toEqual([completedAt]);
    } finally {
      chat.close();
    }
  },
);
