// @vitest-environment jsdom
// What a chat still had to do when the person opened another one, and what it does once however
// often the person presses after a lost answer.
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { RunId, RuntimeRequestId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { act, type ReactNode, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "../composerDraftStore";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import ChatView from "./ChatView";
import { KeptChatPane } from "./chat/KeptChatPane";
import { SendTimeoutError } from "./chat/sendInFlight";
import { toastManager } from "./ui/toast";

const thread = makeThreadFixture();
const failedThread = { ...thread, latestRun: { runId: "refused", status: "failed" } };
const threadRef = scopeThreadRef(thread.environmentId, thread.id);
const bootstrap = { shell: thread, detailRef: threadRef };
const detail = { projection: makeThreadProjectionFixture() };
const now = DateTime.makeUnsafe(thread.createdAt);
const project = {
  id: thread.projectId,
  environmentId: thread.environmentId,
  title: "Project",
  workspaceRoot: "/work/project",
  scripts: [],
};
const requestsAtom = Atom.make<PendingThreadRequests>({ approvals: [], userInputs: [] }).pipe(
  Atom.keepAlive,
);
type Command = { readonly input: Record<string, unknown> };
const state = vi.hoisted(() => ({
  sent: [] as Array<Record<string, unknown>>,
  waitForShell: vi.fn(async (): Promise<boolean> => state.refusal === null),
  lastRunFailed: false,
  /** Resolves to a failure, or to nothing for the usual success. */
  answer: null as
    | null
    | ((command: Command) => Promise<AsyncResult.AsyncResult<unknown, unknown> | void>),
  refusal: null as null | Error,
  composer: null as unknown as {
    readonly onImplementPlanInNewThread: () => Promise<void>;
    readonly promptRef: RefObject<string>;
    readonly composerRef: RefObject<unknown>;
    readonly onSend: () => void;
    readonly bannerItems: ReadonlyArray<{ readonly actions?: ReactNode }>;
  },
  /** The chat's computer; without one the app's own empty list of them is read. */
  computer: null as unknown,
  timeline: null as unknown as {
    readonly onForkFromRun: (input: object) => Promise<void>;
    readonly onSendCardReply: (reply: object) => Promise<void>;
    readonly continueOnModel: {
      readonly candidates: ReadonlyArray<object>;
      readonly onContinue: (candidate: object) => Promise<void>;
      readonly onTryAgain: () => void;
    };
  },
}));

vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: () => bootstrap,
  useSteadyThreadShell: () => (state.lastRunFailed ? failedThread : null),
  useThreadProjection: () => detail,
  useThreadStatus: () => "live",
  useProject: () => project,
  waitForThreadShell: state.waitForShell,
}));
vi.mock("../state/session", async (load) => ({
  ...(await load<typeof import("../state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
  useEnvironmentScopesPending: () => false,
}));
vi.mock("../state/threads", async (load) => {
  const actual = await load<typeof import("../state/threads")>();
  return {
    ...actual,
    environmentThreadDetails: {
      ...actual.environmentThreadDetails,
      pendingRequestsAtom: () => requestsAtom,
    },
  };
});
vi.mock("../state/environments", async (load) => {
  const actual = await load<typeof import("../state/environments")>();
  return {
    ...actual,
    useEnvironments: () => {
      const environments = actual.useEnvironments();
      const { computer } = state;
      return computer === null ? environments : { ...environments, environments: [computer] };
    },
  };
});
vi.mock("../hooks/useEnvironmentDisconnectDelay", () => ({
  useEnvironmentDisconnectDelay: () => true,
}));
vi.mock("../hooks/useSettings", async (load) => ({
  ...(await load<typeof import("../hooks/useSettings")>()),
  useClientSettingsHydrated: () => true,
}));
const run = vi.hoisted(() => async (command: Command) => {
  state.sent.push(command.input ?? command);
  const answer = await state.answer?.(command);
  if (answer) return answer;
  return state.refusal ? AsyncResult.fail(state.refusal) : AsyncResult.success({ sequence: 1 });
});
vi.mock("../state/use-atom-command", async (load) => ({
  ...(await load<typeof import("../state/use-atom-command")>()),
  useAtomCommand: () => run,
}));
vi.mock("../state/use-orchestration-command", async (load) => ({
  ...(await load<typeof import("../state/use-orchestration-command")>()),
  useOrchestrationCommand: () => run,
}));
vi.mock("./chat/continueOnModel", async (load) => ({
  ...(await load<typeof import("./chat/continueOnModel")>()),
  continueOnModelCandidates: () => [
    { instanceId: "claude", model: "model", options: [], label: "Claude" },
  ],
}));
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./chat/ThreadDetailsPanel", () => ({ ThreadDetailsPanel: () => null }));
vi.mock("./chat/MessagesTimeline", () => ({
  MessagesTimeline: (props: typeof state.timeline) => {
    state.timeline = props;
    return null;
  },
}));
vi.mock("./chat/ChatComposer", () => ({
  ChatComposer: (props: typeof state.composer) => {
    state.composer = props;
    return null;
  },
}));

const here = `/${thread.environmentId}/${thread.id}`;
const elsewhere = `/${thread.environmentId}/other`;
const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory({ initialEntries: [here] }),
});
/** The message box holding `prompt`. */
const sendContext = (prompt: string) => ({
  getSendContext: () => ({
    prompt,
    images: [],
    files: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    selectedPromptEffort: null,
    selectedModelSelection: thread.modelSelection,
    multipleModelSelections: null,
    providerAvailable: true,
    selectedProvider: "codex",
    selectedModel: thread.modelSelection.model,
    selectedProviderModels: [],
    interactionMode: "default",
    interactionModeEnabled: true,
  }),
  validateProviderInput: () => true,
  resetCursorState: () => {},
  focus: () => {},
  focusAtEnd: () => {},
});
let root: Root;
const render = (hidden = false) =>
  act(async () =>
    root.render(
      <AppAtomRegistryProvider>
        <RouterContextProvider router={router}>
          <KeptChatPane hidden={hidden}>
            <ChatView
              routeKind="server"
              environmentId={thread.environmentId}
              threadId={thread.id}
            />
          </KeptChatPane>
        </RouterContextProvider>
      </AppAtomRegistryProvider>,
    ),
  );
const goElsewhere = async () => {
  await act(async () => {
    router.history.push(elsewhere);
    await router.load();
  });
  await render(true);
};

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
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  router.history.push(here);
  await router.load();
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  Object.assign(state, {
    sent: [],
    answer: null,
    refusal: null,
    computer: null,
    lastRunFailed: false,
  });
  detail.projection = makeThreadProjectionFixture();
  appAtomRegistry.set(requestsAtom, { approvals: [], userInputs: [] });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("a finished fork is offered to someone who opened another chat meanwhile", async () => {
  const toast = vi.spyOn(toastManager, "add");
  await render();
  let forked = () => {};
  state.answer = () => new Promise((resolve) => (forked = resolve));
  const fork = state.timeline.onForkFromRun({ sourceThreadId: thread.id, runId: RunId.make("r") });
  await goElsewhere();
  await act(async () => {
    forked();
    await fork;
  });
  expect(router.state.location.pathname).toBe(elsewhere);
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Fork ready" }));
});

it("a finished fork opens for someone still in the chat", async () => {
  await render();
  await act(async () =>
    state.timeline.onForkFromRun({ sourceThreadId: thread.id, runId: RunId.make("r") }),
  );
  const target = state.sent.find((input) => input.targetThreadId !== undefined)!.targetThreadId;
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${thread.environmentId}/${target as string}`),
  );
});

/** The chat holds a plan nobody started yet. */
const withPlan = () => {
  const runId = RunId.make("planned");
  detail.projection = {
    ...makeThreadProjectionFixture(),
    runs: [
      {
        id: runId,
        ordinal: 1,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
      },
    ],
    plans: [
      { id: "plan", kind: "proposed_plan", runId, status: "active", markdown: "# Tidy the shed" },
    ],
  } as unknown as typeof detail.projection;
};

it("a plan started in a new chat is offered to someone who opened another chat meanwhile", async () => {
  const toast = vi.spyOn(toastManager, "add");
  withPlan();
  await render();
  state.composer.composerRef.current = sendContext("");
  let created = () => {};
  state.answer = ({ input }) =>
    input.title === undefined ? Promise.resolve() : new Promise((resolve) => (created = resolve));
  let start: Promise<void> | undefined;
  act(() => {
    start = state.composer.onImplementPlanInNewThread();
  });
  expect(state.sent).toContainEqual(expect.objectContaining({ interactionMode: "default" }));
  await goElsewhere();
  await act(async () => {
    created();
    await start;
  });
  expect(state.sent.some((input) => input.sourceProposedPlan !== undefined)).toBe(true);
  expect(router.state.location.pathname).toBe(elsewhere);
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Plan started" }));
});

const lost = AsyncResult.failure(
  Cause.fail(
    new EnvironmentRpcUnavailableError({
      environmentId: thread.environmentId,
      message: "No answer.",
    }),
  ),
);

it("opens a fork that arrived despite a lost answer and lets the next press make a new fork", async () => {
  await render();
  const fork = () =>
    act(async () =>
      state.timeline.onForkFromRun({ sourceThreadId: thread.id, runId: RunId.make("arrived") }),
    );
  state.answer = async () => lost;
  await fork();
  const first = state.sent.find((input) => input.targetThreadId !== undefined)!.targetThreadId;
  expect(router.state.location.pathname).toBe(`/${thread.environmentId}/${first as string}`);
  state.answer = null;
  await fork();
  const forks = state.sent.filter((input) => input.targetThreadId !== undefined);
  expect(forks).toHaveLength(2);
  expect(forks[1]?.targetThreadId).not.toBe(first);
});

it("stays in the original chat on a refused fork without waiting for a new chat", async () => {
  await render();
  state.waitForShell.mockClear();
  state.refusal = new Error("Fork unavailable");
  await act(async () =>
    state.timeline.onForkFromRun({ sourceThreadId: thread.id, runId: RunId.make("refused") }),
  );
  expect(state.waitForShell).not.toHaveBeenCalled();
  expect(router.state.location.pathname).toBe(here);
});

it("forks once when Fork is pressed again after a lost answer", async () => {
  await render();
  const fork = () =>
    act(async () =>
      state.timeline.onForkFromRun({ sourceThreadId: thread.id, runId: RunId.make("lost") }),
    );
  state.answer = async () => lost;
  state.waitForShell.mockResolvedValueOnce(false);
  await fork();
  state.answer = null;
  await fork();
  await fork();
  const forks = state.sent.filter((input) => input.targetThreadId !== undefined);
  const [first, again, another] = forks.map(({ commandId, targetThreadId }) => ({
    commandId,
    targetThreadId,
  }));
  expect(first?.commandId).toBeTruthy();
  expect(again).toEqual(first);
  // Answered, so the next press is another fork.
  expect(another?.targetThreadId).not.toBe(first?.targetThreadId);
});

it.each([
  [
    "an answer to a card",
    () => state.timeline.onSendCardReply({ text: "Approve", context: { card: "one" } }),
  ],
  [
    "Continue on another model",
    () => state.timeline.continueOnModel.onContinue(state.timeline.continueOnModel.candidates[0]!),
  ],
  ["Try again", async () => state.timeline.continueOnModel.onTryAgain()],
])("sends %s once when it is pressed again after a lost answer", async (_what, send) => {
  state.lastRunFailed = true;
  await render();
  const press = () => act(async () => void (await send().catch(() => {})));
  state.answer = async () => lost;
  await press();
  state.answer = null;
  await press();
  await press();
  const sent = state.sent.flatMap((input) => (input.message ? [input] : []));
  const [first, again, another] = sent.map(({ commandId, message }) => ({
    commandId,
    messageId: (message as { readonly messageId: string }).messageId,
  }));
  expect(sent).toHaveLength(3);
  expect(first?.commandId).toBeTruthy();
  expect(again).toEqual(first);
  expect(another?.messageId).not.toBe(first?.messageId);
});

it("tries a failed turn again on the chat's own model", async () => {
  state.lastRunFailed = true;
  await render();
  await act(async () => state.timeline.continueOnModel.onTryAgain());
  const sent = state.sent.find((input) => input.message)!;
  expect(sent).toMatchObject({ message: { text: "Continue." }, dispatchMode: "auto" });
  expect(sent.continueWorkOfRunId).toBeTruthy();
  expect(sent.modelSelection).toBeUndefined();
});

it("ignores a second Try again or Continue click while the first one is still in flight", async () => {
  state.lastRunFailed = true;
  let settle!: () => void;
  state.answer = () =>
    new Promise((resolve) => {
      settle = () => resolve(AsyncResult.success({ sequence: 1 }));
    });
  await render();
  await act(async () => {
    state.timeline.continueOnModel.onTryAgain();
    state.timeline.continueOnModel.onTryAgain();
    void state.timeline.continueOnModel.onContinue(state.timeline.continueOnModel.candidates[0]!);
  });
  expect(state.sent.filter((input) => input.message)).toHaveLength(1);
  await act(async () => settle());
});

it.each([
  ["after a lost answer", lost],
  ["when nothing came for minutes", AsyncResult.failure(Cause.fail(new SendTimeoutError()))],
])("starts a plan in one new chat when it is pressed again %s", async (_when, unanswered) => {
  withPlan();
  await render();
  state.composer.composerRef.current = sendContext("");
  const start = () => act(async () => state.composer.onImplementPlanInNewThread());
  state.answer = async ({ input }) => {
    if (input.sourceProposedPlan !== undefined) return unanswered;
  };
  await start();
  state.answer = null;
  await start();
  const created = state.sent.filter((input) => input.projectId !== undefined);
  const started = state.sent.filter((input) => input.sourceProposedPlan !== undefined);
  expect(created).toHaveLength(2);
  expect(started).toHaveLength(2);
  for (const key of ["commandId", "threadId"]) {
    expect(created[0]![key]).toBeTruthy();
    expect(created[1]![key]).toBe(created[0]![key]);
    expect(started[0]![key]).toBeTruthy();
    expect(started[1]![key]).toBe(started[0]![key]);
  }
  expect(started[0]!.threadId).toBe(created[0]!.threadId);
});

it("says so when a message stays behind because its chat was left before an approval was declined", async () => {
  const toast = vi.spyOn(toastManager, "add");
  const requestId = RuntimeRequestId.make("approval");
  appAtomRegistry.set(requestsAtom, {
    approvals: [
      {
        requestId,
        requestKind: "command",
        createdAt: thread.createdAt,
        responseCapability: "live",
      },
    ],
    userInputs: [],
  } as unknown as PendingThreadRequests);
  await render();
  const prompt = "Do this instead";
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);
  state.composer.promptRef.current = prompt;
  state.composer.composerRef.current = sendContext(prompt);
  let declined = () => {};
  state.answer = ({ input }) =>
    input.decision === "decline"
      ? new Promise((resolve) => (declined = resolve))
      : Promise.resolve();
  await act(async () => void state.composer.onSend());
  expect(state.sent).toContainEqual({ threadId: thread.id, requestId, decision: "decline" });
  await goElsewhere();
  await act(async () => declined());
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Message not sent" })),
  );
  expect(state.sent.some((input) => input.message !== undefined)).toBe(false);
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(prompt);
});

it("switches a disconnected computer back on from its chat without offering to disconnect it again", async () => {
  state.computer = {
    environmentId: thread.environmentId,
    label: "Garden",
    entry: {
      enabled: false,
      target: { _tag: "BearerConnectionTarget", connectionId: "bearer:garden" },
    },
    connection: { phase: "available", error: null, traceId: null },
    serverConfig: null,
  };
  await render();
  const buttons = document.createElement("div");
  const buttonsRoot = createRoot(buttons);
  try {
    await act(async () =>
      buttonsRoot.render(<>{state.composer.bannerItems.map((item) => item.actions)}</>),
    );
    const reconnect = [...buttons.querySelectorAll("button")].find(
      (button) => button.textContent === "Reconnect",
    );
    await act(async () => reconnect!.click());
    expect(state.sent).toContainEqual({ environmentId: thread.environmentId, enabled: true });
    expect(buttons.textContent).not.toContain("Disconnect");
  } finally {
    await act(async () => buttonsRoot.unmount());
  }
});

it.each([
  { place: "in the chat", moved: false, ends: "/" },
  { place: "elsewhere", moved: true, ends: elsewhere },
])("after Disconnect computer, someone $place ends at $ends", async ({ moved, ends }) => {
  state.computer = {
    environmentId: thread.environmentId,
    label: "Tower",
    entry: {
      enabled: true,
      target: { _tag: "BearerConnectionTarget", connectionId: "bearer:tower" },
    },
    connection: { phase: "offline", error: null, traceId: null },
    serverConfig: null,
  };
  await render();
  const buttons = document.createElement("div");
  const buttonsRoot = createRoot(buttons);
  await act(async () =>
    buttonsRoot.render(<>{state.composer.bannerItems.map((item) => item.actions)}</>),
  );
  let disconnected = () => {};
  state.answer = () => new Promise((resolve) => (disconnected = resolve));
  await act(async () => {
    [...buttons.querySelectorAll("button")]
      .find((button) => button.textContent === "Disconnect computer")!
      .click();
  });
  expect(state.sent).toContainEqual(expect.objectContaining({ enabled: false }));
  if (moved) await goElsewhere();
  await act(async () => disconnected());
  await vi.waitFor(() => expect(router.state.location.pathname).toBe(ends));
  await act(async () => buttonsRoot.unmount());
});

it("takes back that the computer is not connected once it is", async () => {
  const connect = (phase: "connected" | "reconnecting") => {
    state.computer = {
      environmentId: thread.environmentId,
      label: "Tower",
      entry: { target: { _tag: "BearerConnectionTarget", connectionId: "bearer:tower" } },
      connection: { phase, error: null, traceId: null },
      serverConfig: null,
    };
    return render();
  };
  const add = vi.spyOn(toastManager, "add");
  const close = vi.spyOn(toastManager, "close");
  await connect("connected");
  state.refusal = new Error("Tower is not connected.");
  await act(async () =>
    state.timeline.onForkFromRun({ sourceThreadId: thread.id, runId: RunId.make("r") }),
  );
  const notice = add.mock.calls.at(-1)![0];
  expect(notice.title).toBe("That did not go through");
  close.mockClear();
  await connect("reconnecting");
  expect(close).not.toHaveBeenCalled();
  await connect("connected");
  expect(close).toHaveBeenCalledWith(notice.id);
});

it("leaves Space to a full-screen video and resumes typing after exit", async () => {
  await render();
  const inserted: string[] = [];
  state.composer.composerRef.current = {
    ...sendContext(""),
    isModelPickerOpen: () => false,
    insertTextAtEnd: (key: string) => inserted.push(key) > 0,
  };
  const video = document.body.appendChild(document.createElement("video"));
  video.controls = true;
  const press = (target: HTMLElement, key: string) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  const pressSpace = (target: HTMLElement) => press(target, " ");
  try {
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: video });
    expect(pressSpace(document.body)).toBe(true);
    expect(pressSpace(video)).toBe(true);
    Reflect.deleteProperty(document, "fullscreenElement");
    expect(pressSpace(video)).toBe(true);
    expect(inserted).toEqual([]);
    expect(pressSpace(document.body)).toBe(false);
    // A message typed right after pressing play still reaches the composer.
    expect(press(video, "h")).toBe(false);
    expect(inserted).toEqual([" ", "h"]);
  } finally {
    Reflect.deleteProperty(document, "fullscreenElement");
    video.remove();
  }
});

it("lets the press that activates the window start a selection before refocusing", async () => {
  await render();
  const frame = () => act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  await frame();
  const focus = vi.fn();
  state.composer.composerRef.current = { ...sendContext(""), focus, focusAtEnd: focus };
  const output = document.body.appendChild(document.createElement("p"));
  output.textContent = "Select this";
  const press = (type: string) =>
    output.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true, pointerId: 1 }));
  const activate = async () => {
    window.dispatchEvent(new Event("focus"));
    press("pointerdown");
    await frame();
    await frame();
  };
  try {
    await activate();
    expect(focus).not.toHaveBeenCalled();
    document.getSelection()!.selectAllChildren(output);
    press("pointerup");
    expect(focus).not.toHaveBeenCalled();
    document.getSelection()!.removeAllRanges();
    await activate();
    expect(focus).not.toHaveBeenCalled();
    press("pointerup");
    expect(focus).toHaveBeenCalledOnce();
  } finally {
    output.remove();
  }
});

it("comes back to the word selected in a kept chat", async () => {
  const box = document.body.appendChild(document.createElement("textarea"));
  box.value = "keep this sentence";
  try {
    await render();
    const focus = () => box.focus();
    state.composer.composerRef.current = {
      ...sendContext(box.value),
      focus,
      focusAtEnd: () => {
        focus();
        box.setSelectionRange(box.value.length, box.value.length);
      },
    };
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    box.setSelectionRange(5, 9);
    await render(true);
    box.blur();
    await render(false);
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    expect(document.activeElement).toBe(box);
    box.setRangeText("the");
    expect(box.value).toBe("keep the sentence");
  } finally {
    box.remove();
  }
});

it("leaves the keyboard to a chat's name that a double click opened for editing", async () => {
  const focus = vi.fn();
  const title = document.body.appendChild(document.createElement("input"));
  title.dataset.chatTitleInput = "";
  await render();
  state.composer.composerRef.current = { ...sendContext(""), focus, focusAtEnd: focus };
  const frame = () => act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  await render(true);
  title.focus();
  await render(false);
  await frame();
  expect(focus).not.toHaveBeenCalled();

  title.remove();
  await render(true);
  await render(false);
  await frame();
  expect(focus).toHaveBeenCalled();
});
