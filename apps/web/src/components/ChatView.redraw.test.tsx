// @vitest-environment jsdom
// ChatView with its big children left out. Each piece of streamed text reaches it, several times a
// second; those children are memoized, so one unstable prop redraws a whole message box.
import { RegistryContext } from "@effect/atom-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { EMPTY_THREAD_HISTORY_META } from "@t3tools/client-runtime/state/threads";
import { MessageId, type MonitorInfo, RunId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "../state/orchestration";
import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";

type Props = Record<string, unknown>;
const { live, drawn, child } = vi.hoisted(() => {
  const drawn = new Map<string, Record<string, unknown>[]>();
  return {
    drawn,
    live: {
      shell: null as unknown,
      detail: null as unknown,
      items: [] as unknown[],
      history: null as unknown,
    },
    /** Stands in for a memoized child and remembers what it was given. */
    child: (name: string) => async (load: () => Promise<object>) => ({
      ...(await load()),
      [name]: (props: Record<string, unknown>) => {
        drawn.set(name, [...(drawn.get(name) ?? []), props]);
        return null;
      },
    }),
  };
});
vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: () => ({ shell: live.shell, detailRef: null }),
  useThreadProjection: () => live.detail,
  useThreadVisibleTurnItems: () => live.items,
  useThreadStatus: () => "live",
  useThreadHistory: () => live.history,
}));
vi.mock("./chat/ChatHeader", child("ChatHeader"));
vi.mock("./chat/ChatComposer", child("ChatComposer"));
vi.mock("./chat/MessagesTimeline", child("MessagesTimeline"));
vi.mock("./chat/ThreadDetailsPanel", child("ThreadDetailsPanel"));

const { default: ChatView } = await import("./ChatView");

const thread = makeThreadFixture();
const base = makeThreadProjectionFixture();
const now = base.thread.createdAt;
const run = {
  id: RunId.make("run-1"),
  ordinal: 1,
  status: "running",
  modelSelection: base.thread.modelSelection,
  providerInstanceId: base.thread.providerInstanceId,
  requestedAt: now,
  startedAt: now,
  completedAt: null,
  userMessageId: MessageId.make("question"),
};
const runs = [run];
const row = (id: string, fields: Props) => ({
  visibility: "local",
  sourceThreadId: base.thread.id,
  sourceItemId: id,
  item: {
    id,
    threadId: base.thread.id,
    runId: run.id,
    nodeId: null,
    parentItemId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    title: null,
    ordinal: 1,
    status: "completed",
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    ...fields,
  },
});
const question = row("question", {
  type: "user_message",
  messageId: "question",
  text: "Hello",
  attachments: [],
  createdBy: "user",
  creationSource: "web",
  inputIntent: "turn_start",
});
const answer = (text: string) =>
  row("answer", {
    type: "assistant_message",
    messageId: "answer",
    text,
    streaming: true,
    status: "running",
  });
const command = (status: string, output: string) =>
  row("command", { type: "command_execution", input: "ls", output, exitCode: null, status });

/** What else the chat holds, such as subagents. */
let also: Props = {};
/** The chat as the client store hands it over: a new object, with the unchanged parts kept. */
function chatShows(...rows: ReadonlyArray<ReturnType<typeof row>>) {
  live.items = [...rows];
  live.detail = {
    projection: {
      ...base,
      runs,
      visibleTurnItems: live.items,
      turnItems: rows.map(({ item }) => item),
      messages: rows.flatMap(({ item }: { item: Props }) =>
        typeof item.text === "string"
          ? [{ ...item, role: item.type === "user_message" ? "user" : "assistant" }]
          : [],
      ),
      ...also,
    },
  };
}

const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});
let monitors: Atom.Writable<AsyncResult.AsyncResult<ReadonlyArray<MonitorInfo>>>;
let root: Root;
let host: HTMLDivElement;
let update = 0;
/** ChatView itself is not memoized, so rendering its parent hands it the newest chat. */
const draw = () =>
  act(async () =>
    root.render(
      <RegistryContext value={appAtomRegistry}>
        <RouterContextProvider router={router}>
          <ChatView
            routeKind="server"
            environmentId={thread.environmentId}
            threadId={thread.id}
            {...{ update: (update += 1) }}
          />
        </RouterContextProvider>
      </RegistryContext>,
    ),
  );
/** Draws once and names the props that changed, by child. */
async function changedBy(change: () => void) {
  for (const [name, all] of drawn) drawn.set(name, [all.at(-1)!]);
  change();
  await draw();
  return Object.fromEntries(
    [...drawn].map(([name, [before, ...after]]) => [
      name,
      [...new Set(after.flatMap((next) => Object.keys({ ...before, ...next })))].filter((key) =>
        after.some((next) => !Object.is(before![key], next[key])),
      ),
    ]),
  );
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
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
  monitors = Atom.make<AsyncResult.AsyncResult<ReadonlyArray<MonitorInfo>>>(AsyncResult.initial());
  vi.spyOn(orchestrationEnvironment, "monitors").mockReturnValue(monitors);
  live.shell = { ...thread, latestRun: { ...run, runId: run.id } };
  live.history = { ...EMPTY_THREAD_HISTORY_META };
  chatShows(question, answer("One"));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await draw();
  await draw();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  drawn.clear();
  also = {};
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const onlyTheTimeline = {
  ChatHeader: [],
  ChatComposer: [],
  ThreadDetailsPanel: [],
  MessagesTimeline: ["timelineEntries"],
};

it("streamed text and tool output redraw the timeline, not the message box beside it", async () => {
  expect(await changedBy(() => {})).toEqual({ ...onlyTheTimeline, MessagesTimeline: [] });
  expect(await changedBy(() => chatShows(question, answer("One two")))).toEqual(onlyTheTimeline);
  expect(
    await changedBy(() => chatShows(question, answer("One two"), command("running", "a"))),
  ).toEqual(onlyTheTimeline);
  expect(
    await changedBy(() => chatShows(question, answer("One two"), command("running", "a\nb"))),
  ).toEqual(onlyTheTimeline);
});

it("the first empty monitor list leaves the chat alone, then the stop summary follows the work", async () => {
  const renders = drawn.get("ChatComposer")!.length;
  const report = (list: ReadonlyArray<MonitorInfo>) =>
    act(async () => appAtomRegistry.set(monitors, AsyncResult.success(list)));
  await report([]);
  expect(drawn.get("ChatComposer")!.length).toBe(renders);
  await report([
    {
      monitorId: "build",
      threadId: thread.id,
      description: "Watch build",
      startedAt: 0,
      timeoutMs: null,
      persistent: false,
    },
  ]);
  expect(drawn.get("ChatComposer")!.at(-1)!.stopHelperSummary).toContain("Watch build");
  const whileRunning = drawn.get("ChatComposer")!.length;
  await act(async () => {
    appAtomRegistry.update(monitors, (current) => AsyncResult.waiting(current));
  });
  expect(drawn.get("ChatComposer")!.length).toBe(whileRunning);
  await report([]);
  expect(drawn.get("ChatComposer")!.at(-1)!.stopHelperSummary).toBeNull();
});

it("a long chat, which offers its pictures and files, keeps its header while text arrives", async () => {
  live.history = { ...EMPTY_THREAD_HISTORY_META, historyCursor: "older", hasMoreHistory: true };
  await draw();
  expect(drawn.get("ChatHeader")!.at(-1)!.onOpenMedia).toBeTypeOf("function");
  expect(await changedBy(() => chatShows(question, answer("One two")))).toEqual(onlyTheTimeline);
});

it("a chat with subagents and a task list keeps its message box while text arrives", async () => {
  const subagent = {
    id: "subagent",
    threadId: base.thread.id,
    runId: run.id,
    parentNodeId: "node",
    origin: "app_owned",
    createdBy: "agent",
    driver: "codex",
    providerInstanceId: run.providerInstanceId,
    providerThreadId: null,
    childThreadId: "subagent-chat",
    nativeTaskRef: null,
    prompt: "Look into it",
    title: "Look into it",
    model: "gpt-5.4",
    status: "running",
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  };
  const tasks = {
    id: "tasks",
    threadId: base.thread.id,
    runId: run.id,
    nodeId: null,
    kind: "todo_list",
    status: "active",
    steps: [{ id: "step", text: "Look", status: "running" }],
  };
  also = { subagents: [subagent], plans: [tasks] };
  const started = await changedBy(() => chatShows(question, answer("One")));
  expect(started.ChatComposer).toEqual(
    expect.arrayContaining(["bannerItems", "activeTasksProgress", "activeTaskSteps"]),
  );

  expect(await changedBy(() => chatShows(question, answer("One two")))).toEqual(onlyTheTimeline);
  // The chat's row in the list is decoded anew with each update, several times a second.
  const moved = await changedBy(() => {
    live.shell = { ...(live.shell as object), updatedAt: "2026-12-24T12:00:00.000Z" };
  });
  expect(moved.ChatComposer).toEqual([]);

  // What the message box does show still arrives.
  also = { subagents: [subagent], plans: [{ ...tasks, steps: [] }] };
  const done = await changedBy(() => chatShows(question, answer("One two")));
  expect(done.ChatComposer).toEqual(expect.arrayContaining(["activeTasksProgress"]));
  also = { subagents: [{ ...subagent, status: "completed", completedAt: now }], plans: [] };
  const finished = await changedBy(() => chatShows(question, answer("One two")));
  expect(finished.ChatComposer).toEqual(expect.arrayContaining(["bannerItems"]));
});

it.each([true, false])(
  "follows new replies when folding a row reveals the end without scrolling (gap reported: %s)",
  async (reportedGap) => {
    const newest = () => drawn.get("MessagesTimeline")!.at(-1)!;
    // The pointer presses a row while the extra content puts the end below the viewport.
    await act(async () => {
      (newest().onManualNavigation as () => void)();
      if (reportedGap) (newest().onIsAtEndChange as (atEnd: boolean) => void)(false);
    });
    expect(newest().liveFollowEnabled).toBe(false);
    await act(async () => (newest().onToolOutputCollapsedAtEnd as () => void)());
    await changedBy(() => chatShows(question, answer("One two")));
    expect(newest().liveFollowEnabled).toBe(true);
  },
);

it("the way back to the newest message sits level with a side tab it does not touch", async () => {
  const at = (left: number, right: number, top: number, bottom: number) =>
    ({ left, right, top, bottom, width: right - left, height: bottom - top }) as DOMRect;
  let tab = at(600, 700, 500, 534);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.dataset.composerBannerSurface === "attached") return tab;
    if (this.dataset.chatComposerMainSurface === "true") return at(100, 700, 534, 714);
    if (this.dataset.chatComposerOverlay === "true") return at(0, 800, 500, 714);
    return at(340, 460, 450, 480);
  });
  // What the message box, left out here, puts in its place.
  const overlay = host.querySelector("[data-chat-composer-overlay]")!;
  const box = document.createElement("div");
  box.dataset.chatComposerMainSurface = "true";
  const banner = document.createElement("div");
  banner.dataset.composerBannerSurface = "attached";
  overlay.append(banner, box);

  const newest = () => drawn.get("MessagesTimeline")!.at(-1)!;
  await act(async () => {
    (newest().onManualNavigation as () => void)();
    (newest().onIsAtEndChange as (atEnd: boolean) => void)(false);
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  const pill = () => host.querySelector<HTMLElement>(".chat-scroll-to-bottom")!;
  // 214 px of message box with its tab, less the 34 px the tab adds beside the button.
  expect(pill().style.bottom).toBe(`${214 - 34 + 4}px`);

  // A tab under the button lifts it.
  tab = at(100, 700, 500, 534);
  await act(async () => (newest().onIsAtEndChange as (atEnd: boolean) => void)(true));
  await act(async () => {
    (newest().onManualNavigation as () => void)();
    (newest().onIsAtEndChange as (atEnd: boolean) => void)(false);
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  expect(pill().style.bottom).toBe(`${214 + 4}px`);
});

it.each([
  [true, true, false],
  [false, true, false],
  [false, false, false],
  [false, true, true],
])(
  "Jump to latest respects reduced motion (%s) and keyboard focus (%s) even far back (%s)",
  async (reduce, keyboard, far) => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: reduce && query === "(prefers-reduced-motion: reduce)",
      addEventListener() {},
      removeEventListener() {},
    }));
    const overlay = host.querySelector("[data-chat-composer-overlay]")!;
    const editor = document.createElement("textarea");
    editor.dataset.testid = "composer-editor";
    editor.value = "A draft in progress";
    overlay.append(editor);
    editor.focus();
    editor.setSelectionRange(2, 7);
    const timeline = drawn.get("MessagesTimeline")!.at(-1)!;
    const list = timeline.listRef as { current: unknown };
    const scrollToEnd = vi.fn();
    vi.useFakeTimers();
    try {
      await act(async () => {
        (timeline.onManualNavigation as () => void)();
        (timeline.onIsAtEndChange as (atEnd: boolean) => void)(false);
        await vi.advanceTimersByTimeAsync(200);
      });
      const jump = host.querySelector<HTMLButtonElement>(".chat-scroll-to-bottom button")!;
      list.current = {
        scrollToEnd,
        getState: () =>
          far ? { scroll: 180_000, contentLength: 900_000, scrollLength: 900 } : undefined,
        getScrollableNode: () => null,
      };
      const other = overlay.appendChild(document.createElement("button"));
      (keyboard ? jump : other).focus();
      await act(async () => jump.click());
      await act(async () => vi.advanceTimersToNextFrame());
      expect.soft(document.activeElement === (keyboard ? editor : other)).toBe(true);
      expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 7]);
      expect(scrollToEnd).toHaveBeenCalledWith({ animated: !reduce && !far });
    } finally {
      list.current = null;
      vi.useRealTimers();
    }
  },
);
