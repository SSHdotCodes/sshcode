// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  RunId,
  RuntimeRequestId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { act, type ReactNode, type RefObject, useImperativeHandle } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { flushDrafts } from "../chatWindow/sharedDrafts";
import { discardDeliveredSentDraft, DraftId, useComposerDraftStore } from "../composerDraftStore";
import * as windowRole from "../chatWindow/chatWindowRole";
import { useAttachmentUploadStore } from "../lib/attachmentUploadQueue";
import { usePendingUserInputDraftStore } from "../pendingUserInputDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom, serverEnvironment } from "../state/server";
import { threadEnvironment } from "../state/threads";
import { makeThreadFixture, makeThreadProjectionFixture } from "../test-fixtures";
import { answeredRequestsAtom } from "./chat/answeredRequests";
import ChatView from "./ChatView";
import { clearRepeatedMessage, getRepeatedMessage } from "./settings/repeatedMessage";
import { repeatedMessageDraft } from "./settings/scheduledTasksSettings.logic";
import type { ChatComposerProps } from "./chat/ChatComposer";
import type { EditQueuedRunRequest } from "./chat/QueuedRunsControl";
import { useRecoveredQueuedEdits } from "./chat/recoveredQueuedEdits";
import { toastManager } from "./ui/toast";
import { questionAttachmentDraftId } from "../questionAttachments";

const threads = ["first", "other"].map((name) => makeThreadFixture({ id: ThreadId.make(name) }));
const [first, other] = threads.map((thread) => scopeThreadRef(thread.environmentId, thread.id));
const base = makeThreadProjectionFixture();
const bootstraps = new Map(
  threads.map((thread) => [
    thread.id,
    { shell: thread, detailRef: scopeThreadRef(thread.environmentId, thread.id) },
  ]),
);
const details = new Map(
  threads.map(({ id }) => [id, { projection: { ...base, thread: { ...base.thread, id } } }]),
);
const emptyDetails = [...details];
const project = {
  id: base.thread.projectId,
  environmentId: first!.environmentId,
  title: "Project",
  workspaceRoot: "/project",
  defaultModelSelection: null,
  scripts: [],
};
const plan = {
  id: "plan",
  runId: null,
  planMarkdown: "# Plan",
  status: "active",
  createdAt: "2026-12-24T00:00:00.000Z",
  updatedAt: "2026-12-24T00:00:00.000Z",
};
const question = {
  requestId: "ask",
  createdAt: "2026-12-24T00:00:00.000Z",
  questions: [
    {
      id: "which",
      header: "Which",
      question: "Which logs?",
      options: [{ label: "Today's", description: "" }],
      multiSelect: false,
    },
  ],
  responseCapability: "live",
  dismissible: true,
};
const pendingRequests = Atom.family((_threadKey: string) =>
  Atom.keepAlive(Atom.make({ approvals: [], userInputs: [] } as { userInputs: unknown[] })),
);
/** Opens these questions in the chat, or closes what is open there. */
const ask = (ref: ScopedThreadRef, userInputs: ReadonlyArray<unknown>) =>
  appAtomRegistry.set(pendingRequests(scopedThreadKey(ref)), {
    approvals: [],
    userInputs: [...userInputs],
  } as never);
const state = vi.hoisted(() => ({
  plan: false,
  answer: null as null | Promise<unknown>,
  answers: null as unknown,
  composer: null as null | ChatComposerProps,
  sent: [] as Array<unknown>,
  onSend: null as null | (() => void),
  editQueued: null as null | ((request: EditQueuedRunRequest) => void),
}));

vi.mock("../state/entities", async (load) => ({
  ...(await load<typeof import("../state/entities")>()),
  useThreadBootstrap: (ref: ScopedThreadRef) =>
    bootstraps.get(ref.threadId) ?? { shell: null, detailRef: null },
  useThreadProjection: (ref: ScopedThreadRef | null) =>
    ref ? details.get(ref.threadId) : undefined,
  useThreadStatus: () => "live",
  useProject: () => project,
}));
vi.mock("../state/threads", async (load) => {
  const actual = await load<typeof import("../state/threads")>();
  return {
    ...actual,
    environmentThreadDetails: {
      ...actual.environmentThreadDetails,
      pendingRequestsAtom: (ref: ScopedThreadRef) => pendingRequests(scopedThreadKey(ref)),
    },
  };
});
vi.mock("../state/session", async (load) => ({
  ...(await load<typeof import("../state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
  useEnvironmentScopesPending: () => false,
}));
vi.mock("../hooks/useSettings", async (load) => ({
  ...(await load<typeof import("../hooks/useSettings")>()),
  useClientSettingsHydrated: () => true,
}));
const environments = {
  isReady: true,
  presentationById: new Map(),
  environments: [
    {
      environmentId: first!.environmentId,
      label: "Workstation",
      connection: { phase: "connected" },
      serverConfig: null,
    },
  ],
};
vi.mock("../state/environments", async (load) => ({
  ...(await load<typeof import("../state/environments")>()),
  useEnvironments: () => environments,
}));
vi.mock("../state/use-atom-command", async (load) => {
  const actual = await load<typeof import("../state/use-atom-command")>();
  return {
    ...actual,
    useAtomCommand: ((command, options) => {
      const run = actual.useAtomCommand(command, options);
      if ((command as unknown) === serverEnvironment.upsertScheduledTask)
        return async ({ input }: { input: { schedule: { runAt: string } } }) =>
          AsyncResult.success({ task: { ...input, nextRunAt: input.schedule.runAt } });
      if (
        (command as unknown) === serverEnvironment.openSideChat ||
        (command as unknown) === threadEnvironment.editQueuedRun
      ) {
        return ({ input }: { input: unknown }) => {
          state.sent.push(input);
          return new Promise(() => {});
        };
      }
      if ((command as unknown) === threadEnvironment.dismissUserInput)
        return () => new Promise(() => {});
      return run;
    }) as typeof actual.useAtomCommand,
  };
});
vi.mock("../state/use-orchestration-command", async (load) => ({
  ...(await load<typeof import("../state/use-orchestration-command")>()),
  useOrchestrationCommand: () => async (command: { readonly input: unknown }) => {
    state.sent.push(command.input);
    const input = command.input as object;
    if (state.answer && ("message" in input || "projectId" in input || "answers" in input))
      return state.answer;
    return AsyncResult.success({ sequence: 1 });
  },
}));
vi.mock("../session-logic", async (load) => {
  const actual = await load<typeof import("../session-logic")>();
  return {
    ...actual,
    isLatestRunSettled: (...args: Parameters<typeof actual.isLatestRunSettled>) =>
      state.plan || actual.isLatestRunSettled(...args),
  };
});
vi.mock("@t3tools/client-runtime/state/proposed-plan", async (load) => ({
  ...(await load<typeof import("@t3tools/client-runtime/state/proposed-plan")>()),
  findLatestProposedPlan: () => (state.plan ? plan : null),
  shouldShowPlanFollowUpPrompt: () => state.plan,
}));
vi.mock("./chat/QueuedRunsControl", () => ({
  QueuedRunsControl: (props: { onEditQueuedRun: typeof state.editQueued }) => {
    state.editQueued = props.onEditQueuedRun;
    return null;
  },
}));
vi.mock("./chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./chat/ChatComposer", () => ({
  ChatComposer: (props: {
    onSend: () => void;
    composerRef: RefObject<unknown>;
    composerDraftTarget: ScopedThreadRef;
    promptRef: { current: string };
    activePendingDraftAnswers: unknown;
    activePendingProgress: { customAnswer: string } | null;
    queuedRunsControl: ReactNode;
  }) => {
    state.onSend = props.onSend;
    state.answers = props.activePendingDraftAnswers;
    state.composer = props as unknown as ChatComposerProps;
    const prompt = useComposerDraftStore(
      (store) => store.getComposerDraft(props.composerDraftTarget)?.prompt ?? "",
    );
    // An open question's answer is what the box shows then.
    props.promptRef.current = props.activePendingProgress?.customAnswer ?? prompt;
    useImperativeHandle(props.composerRef, () => ({
      focus: () => {},
      focusAtEnd: () => {},
      resetCursorState: () => {},
      validateProviderInput: () => true,
      getSendContext: () => ({
        prompt,
        images: [],
        files: [],
        terminalContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        threadContexts: [],
        selectedPromptEffort: null,
        selectedModelSelection: threads[0]!.modelSelection,
        multipleModelSelections: null,
        providerAvailable: true,
        selectedProvider: "codex",
        selectedModel: "gpt-5.4",
        selectedProviderModels: [],
        interactionMode: "default",
        interactionModeEnabled: state.plan,
      }),
    }));
    return props.queuedRunsControl;
  },
}));

const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory({ initialEntries: ["/"] }),
});

beforeEach(() => {
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { addEventListener() {}, removeEventListener() {} },
  });
  Object.assign(state, { plan: false, answer: null });
  state.sent.length = 0;
  usePendingUserInputDraftStore.setState({ answersByRequestKey: {} });
  for (const [id, detail] of emptyDetails) details.set(id, detail);
  for (const ref of [first!, other!]) {
    ask(ref, []);
    appAtomRegistry.set(answeredRequestsAtom(scopedThreadKey(ref)), new Set());
  }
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
});
afterEach(() => vi.unstubAllGlobals());

/** One chat view for every chat, as a chat's own window and a split pane have it. */
function view() {
  const host = document.createElement("div");
  const root = createRoot(host);
  return {
    isLocked: () => host.querySelector("[inert][aria-busy=true]") !== null,
    open: (ref: ScopedThreadRef) =>
      act(async () =>
        root.render(
          <RegistryContext.Provider value={appAtomRegistry}>
            <RouterContextProvider router={router}>
              <ChatView
                routeKind="server"
                environmentId={ref.environmentId}
                threadId={ref.threadId}
              />
            </RouterContextProvider>
          </RegistryContext.Provider>,
        ),
      ),
    press: () => act(async () => void state.onSend!()),
    unmount: () => act(async () => root.unmount()),
  };
}

it.each([false, true])(
  "sends code with its indentation, without the blank line after it (plan %s)",
  async (plan) => {
    const { open, press, unmount } = view();
    state.plan = plan;
    const text = "    if ready:\n        return result";
    useComposerDraftStore.getState().setPrompt(first!, `\n${text}\n\n`);
    await open(first!);
    await press();
    await unmount();
    expect(state.sent.at(-1)).toMatchObject({ threadId: "first", message: { text } });
  },
);

const failures = {
  refused: Cause.fail(new Error("Not allowed.")),
  unconfirmed: Cause.interrupt(),
};
it.each(["refused", "unconfirmed"] as const)(
  "offers an answer to a plan again when it is %s and something newer is typed",
  async (outcome) => {
    const { open, press, unmount } = view();
    const toast = vi.spyOn(toastManager, "add");
    let answer!: (result: unknown) => void;
    const answered = new Promise<unknown>((resolve) => (answer = resolve));
    Object.assign(state, { plan: true, answer: answered });
    const chat = other!;
    const draft = useComposerDraftStore.getState();
    draft.setPrompt(chat, "leave the last step out");
    await open(chat);
    await press();
    expect(state.sent).toContainEqual(
      expect.objectContaining({
        interactionMode: "plan",
        message: expect.objectContaining({ text: "leave the last step out" }),
      }),
    );
    await act(async () => draft.setPrompt(chat, "and then the tests"));
    toast.mockClear();
    await act(async () => answer(AsyncResult.failure(failures[outcome])));

    expect(toast.mock.calls.map(([shown]) => shown.actionProps?.children)).toEqual([
      "Copy message",
    ]);
    // It did arrive after all: that is no reason to drop what was typed since.
    discardDeliveredSentDraft(chat);
    expect(useComposerDraftStore.getState().getComposerDraft(chat)?.prompt).toBe(
      "and then the tests",
    );
    toast.mockRestore();
    await unmount();
  },
);

it("does not offer a message that arrived as the answer to the question it led to", async () => {
  const chat = other!;
  Object.assign(state, {
    answer: Promise.resolve(AsyncResult.failure(Cause.interrupt())),
  });
  useComposerDraftStore.getState().setPrompt(chat, "please check the logs");
  const before = view();
  await before.open(chat);
  await before.press();
  const promptOf = () => useComposerDraftStore.getState().getComposerDraft(chat)?.prompt ?? "";
  expect(promptOf()).toBe("please check the logs");
  await before.unmount();

  // It had arrived, and the agent asked something meanwhile.
  const sent = state.sent.at(-1) as { message: { messageId: string } };
  const detail = details.get(chat.threadId)!;
  details.set(chat.threadId, {
    projection: { ...detail.projection, messages: [{ id: sent.message.messageId } as never] },
  });
  ask(other!, [question]);
  const after = view();
  await after.open(chat);
  expect(JSON.stringify(state.answers)).not.toContain("please check the logs");
  expect(promptOf()).toBe("");
  await after.unmount();
});

it.each([false, true])(
  "does not put back a message the chat already shows (plan %s)",
  async (plan) => {
    const chat = other!;
    const { open, press, unmount } = view();
    const close = vi.spyOn(toastManager, "close");
    let answer!: (result: unknown) => void;
    const answered = new Promise<unknown>((resolve) => (answer = resolve));
    Object.assign(state, { plan, answer: answered });
    useComposerDraftStore.getState().setPrompt(chat, "please check the logs");
    await open(chat);
    await press();
    const sent = state.sent.at(-1) as { message: { messageId: string } };
    const detail = details.get(chat.threadId)!;
    details.set(chat.threadId, {
      projection: { ...detail.projection, messages: [{ id: sent.message.messageId } as never] },
    });
    await open(chat);
    close.mockClear();

    // Only the reply to the send is lost. Nothing else changes in the chat afterwards.
    await act(async () => answer(AsyncResult.failure(Cause.interrupt())));
    expect(useComposerDraftStore.getState().getComposerDraft(chat)?.prompt ?? "").toBe("");
    // Nor does the offer to send it again stay.
    expect(close).toHaveBeenCalledWith(expect.stringContaining(scopedThreadKey(chat)));
    close.mockRestore();
    await unmount();
  },
);

it.each([false, true])(
  "withdraws the offer to copy an unanswered send when it arrives beside a newer draft (plan %s)",
  async (plan) => {
    const chat = other!;
    const { open, press, unmount } = view();
    const add = vi.spyOn(toastManager, "add");
    const close = vi.spyOn(toastManager, "close");
    let answer!: (result: unknown) => void;
    const answered = new Promise<unknown>((resolve) => (answer = resolve));
    Object.assign(state, { plan, answer: answered });
    const draft = useComposerDraftStore.getState();
    draft.setPrompt(chat, "first");
    try {
      await open(chat);
      await press();
      const sent = state.sent.at(-1) as { message: { messageId: string } };
      await act(async () => draft.setPrompt(chat, "second"));
      add.mockClear();
      await act(async () => answer(AsyncResult.failure(Cause.interrupt())));
      expect(add).toHaveBeenCalledOnce();
      const notice = add.mock.calls[0]![0];
      expect(notice.actionProps?.children).toBe("Copy message");
      const toastId = add.mock.results[0]!.value;
      expect(close).not.toHaveBeenCalledWith(toastId);
      const detail = details.get(chat.threadId)!;
      details.set(chat.threadId, {
        projection: { ...detail.projection, messages: [{ id: sent.message.messageId } as never] },
      });
      await open(chat);
      expect(close).toHaveBeenCalledWith(toastId);
      expect(useComposerDraftStore.getState().getComposerDraft(chat)?.prompt).toBe("second");
      expect(notice.description).toContain("Check the chat before sending it again");
    } finally {
      add.mockRestore();
      close.mockRestore();
      await unmount();
    }
  },
);

it("does not put a failed message behind a question that opened meanwhile", async () => {
  const chat = other!;
  const { open, press, unmount } = view();
  const toast = vi.spyOn(toastManager, "add");
  let answer!: (result: unknown) => void;
  const answered = new Promise<unknown>((resolve) => (answer = resolve));
  Object.assign(state, { answer: answered });
  useComposerDraftStore.getState().setPrompt(chat, "use the staging data");
  await open(chat);
  await press();
  await act(async () => ask(chat, [question]));
  toast.mockClear();
  await act(async () => answer(AsyncResult.failure(Cause.fail(new Error("Not allowed.")))));

  // The composer shows the answer now, and its next key replaces the chat's draft.
  expect(toast.mock.calls.map(([shown]) => shown.actionProps?.children)).toEqual(["Copy message"]);
  expect(useComposerDraftStore.getState().getComposerDraft(chat)?.prompt ?? "").toBe("");
  toast.mockRestore();
  await unmount();
});

/** Opens chat `first` and edits the message that waits in its queue. */
async function editQueuedMessage(open: ReturnType<typeof view>["open"]) {
  const messageId = MessageId.make("queued-message");
  const runId = RunId.make("queued-run");
  const detail = details.get(first!.threadId)!;
  details.set(first!.threadId, {
    projection: {
      ...detail.projection,
      runs: [
        {
          id: runId,
          status: "queued",
          modelSelection: base.thread.modelSelection,
          providerInstanceId: base.thread.providerInstanceId,
          requestedAt: base.thread.createdAt,
          startedAt: null,
          completedAt: null,
        } as never,
      ],
      messages: [{ id: messageId, text: "queued words", attachments: [] } as never],
    },
  });
  useComposerDraftStore.getState().setPrompt(other!, "");
  await open(first!);
  await act(async () =>
    state.editQueued!({ runId, messageId, text: "queued words", attachments: [] }),
  );
}

it("sends the chat draft when another window cancels the open queued edit", async () => {
  const { open, press, unmount } = view();
  const store = useComposerDraftStore.getState();
  store.setPrompt(first!, "a separate follow-up");
  await editQueuedMessage(open);
  const edit = state.composer!.composerDraftTarget;
  if (typeof edit !== "string") throw new Error("Expected a queued edit");
  const entry = useRecoveredQueuedEdits.getState().entries[edit]!;
  await act(async () => {
    store.clearComposerContent(edit);
    useRecoveredQueuedEdits.getState().remove(edit);
  });
  // Reopening the same edit over there must not take this box back.
  await act(async () => {
    useRecoveredQueuedEdits.getState().put(entry);
    store.setPrompt(edit, "reopened elsewhere");
  });
  await press();
  await unmount();
  const reopened = store.getComposerDraft(edit)?.prompt;
  store.clearComposerContent(edit);
  useRecoveredQueuedEdits.getState().remove(edit);
  expect(state.sent).toMatchObject([
    { threadId: "first", message: { text: "a separate follow-up" } },
  ]);
  expect(reopened).toBe("reopened elsewhere");
});

it("does not answer another chat's question with the edit of a queued message", async () => {
  const { open, unmount } = view();
  await editQueuedMessage(open);

  ask(other!, [question]);
  await open(other!);
  expect(JSON.stringify(state.answers)).not.toContain("queued words");
  await unmount();
});

it("does not answer a question with the queued message that is being edited", async () => {
  const { open, press, unmount } = view();
  const store = useComposerDraftStore.getState();
  await editQueuedMessage(open);
  const edit = state.composer!.composerDraftTarget;
  await act(async () => store.setPrompt(edit, "queued words, edited"));
  await act(async () => ask(first!, [question]));
  expect(JSON.stringify(state.answers)).not.toContain("queued words");

  // The edit waits above the box, and another one cannot take the place of the answer.
  await act(async () =>
    state.editQueued!({
      runId: RunId.make("queued-run"),
      messageId: MessageId.make("queued-message"),
      text: "queued words",
      attachments: [],
    }),
  );
  await act(async () =>
    state.composer!.onChangeActivePendingUserInputCustomAnswer(
      "which",
      "Only today",
      10,
      10,
      false,
    ),
  );
  state.sent.length = 0;
  await press();
  expect(state.sent).toMatchObject([{ answers: { which: "Only today" } }]);
  expect(store.getComposerDraft(edit)?.prompt).toBe("queued words, edited");
  await unmount();
});

it("keeps empty cells on the edges of a spreadsheet in a queued edit", async () => {
  const { open, press, unmount } = view();
  await editQueuedMessage(open);
  const text = "\tNorth\tSouth\nUnits\t13\t";
  const target = state.composer!.composerDraftTarget;
  await act(async () => useComposerDraftStore.getState().setPrompt(target, text));
  await press();
  await unmount();
  expect(state.sent).toMatchObject([{ text }]);
});

it("does not send a side question when saving a queued edit", async () => {
  const { open, press, unmount } = view();
  const saved = bootstraps.get(first!.threadId)!;
  const toast = vi.spyOn(toastManager, "add");
  const store = useComposerDraftStore.getState();
  const text = "/side Which test failed?";
  // A started chat has a locked provider and recognizes its side command.
  bootstraps.set(first!.threadId, { ...saved, shell: { ...saved.shell, itemCount: 1 } });
  try {
    await editQueuedMessage(open);
    const target = state.composer!.composerDraftTarget;
    await act(async () => store.setPrompt(target, text));
    await press();
    expect(state.sent).toEqual([]);
    expect(store.getComposerDraft(target)?.prompt).toBe(text);
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "The queued message hasn't changed" }),
    );
  } finally {
    bootstraps.set(first!.threadId, saved);
    toast.mockRestore();
    await unmount();
  }
});

it("does not lock the message box of another chat while an edit is being saved", async () => {
  const { open, press, isLocked, unmount } = view();
  await editQueuedMessage(open);
  await press();
  expect(isLocked()).toBe(true);
  await open(other!);
  expect(isLocked()).toBe(false);
  await unmount();
});

/** Opens chat `other` with a question and types an answer to it. */
async function answerQuestion(open: ReturnType<typeof view>["open"], text: string) {
  ask(other!, [question]);
  useComposerDraftStore.getState().setPrompt(other!, "");
  await open(other!);
  await act(async () =>
    state.composer!.onChangeActivePendingUserInputCustomAnswer(
      "which",
      text,
      text.length,
      text.length,
      false,
    ),
  );
}

it("puts text that an option took the place of back into the box once the question is answered", async () => {
  const { open, press, unmount } = view();
  await answerQuestion(open, "also look at the memory use");
  await act(async () => state.composer!.onSelectActivePendingUserInputOption("which", "Today's"));
  await act(async () =>
    state.composer!.onChangeActivePendingUserInputCustomAnswer(
      "which",
      "Only today",
      10,
      10,
      false,
    ),
  );
  state.sent.length = 0;
  await press();
  expect(state.sent).toMatchObject([{ answers: { which: "Only today" } }]);
  expect(useComposerDraftStore.getState().getComposerDraft(other!)?.prompt).toBe(
    "also look at the memory use",
  );
  await unmount();
});

const screenshot = () => ({
  type: "image" as const,
  id: "screenshot",
  name: "screenshot.png",
  mimeType: "image/png",
  sizeBytes: 5,
  previewUrl: "blob:screenshot",
  file: new File(["image"], "screenshot.png", { type: "image/png" }),
});

it("keeps what was typed and attached for a question that is dismissed", async () => {
  const { open, unmount } = view();
  await answerQuestion(open, "Only today");
  const attached = questionAttachmentDraftId(
    other!.environmentId,
    other!.threadId,
    question.requestId,
    "which",
  );
  await act(async () => {
    useComposerDraftStore.getState().addImages(attached, [screenshot()]);
    state.composer!.onDismissActivePendingUserInput(RuntimeRequestId.make(question.requestId));
  });

  // The chat shows it closed before the computer's reply to the click is here.
  const detail = details.get(other!.threadId)!;
  details.set(other!.threadId, {
    projection: {
      ...detail.projection,
      runtimeRequests: [
        { id: question.requestId, kind: "user_input", status: "resolved" } as never,
      ],
      turnItems: [
        {
          type: "user_input_request",
          requestId: question.requestId,
          questions: question.questions,
        } as never,
      ],
    },
  });
  await act(async () => ask(other!, []));
  await open(other!);
  const draft = useComposerDraftStore.getState().getComposerDraft(other!);
  expect(draft?.prompt).toBe("Only today");
  expect(draft?.images.map(({ id }) => id)).toEqual(["screenshot"]);
  expect(usePendingUserInputDraftStore.getState().answersByRequestKey).toEqual({});
  await unmount();
});

it("puts every answer back into the box once they are refused because another window was first", async () => {
  const { open, press, unmount } = view();
  let answer!: (result: unknown) => void;
  const answered = new Promise<unknown>((resolve) => (answer = resolve));
  const questions = [question.questions[0]!, { ...question.questions[0]!, id: "where" }];
  state.answer = answered;
  ask(other!, [{ ...question, questions }]);
  useComposerDraftStore.getState().setPrompt(other!, "");
  await open(other!);
  const type = (id: string, text: string) =>
    act(async () =>
      state.composer!.onChangeActivePendingUserInputCustomAnswer(
        id,
        text,
        text.length,
        text.length,
        false,
      ),
    );
  await type("which", "Only today");
  await act(async () => state.composer!.onAdvanceActivePendingUserInput());
  await type("where", "On the old disk");
  await press();
  expect(state.sent).toMatchObject([
    { answers: { which: "Only today", where: "On the old disk" } },
  ]);

  // The other window's answers close the card before the refusal is here.
  const detail = details.get(other!.threadId)!;
  details.set(other!.threadId, {
    projection: {
      ...detail.projection,
      runtimeRequests: [
        { id: question.requestId, kind: "user_input", status: "resolved" } as never,
      ],
      turnItems: [
        { type: "user_input_request", requestId: question.requestId, questions } as never,
      ],
    },
  });
  await act(async () => ask(other!, []));
  await open(other!);

  // Nothing else changes in the chat after it.
  await act(async () =>
    answer(AsyncResult.failure(Cause.fail(new Error("This was already answered.")))),
  );
  const prompt = useComposerDraftStore.getState().getComposerDraft(other!)?.prompt;
  expect(prompt).toContain("Only today");
  expect(prompt).toContain("On the old disk");
  await unmount();
});

it.each(["refused", "accepted"])(
  "puts the picture of an answer back only when it was refused (%s)",
  async (outcome) => {
    const { open, press, unmount } = view();
    let answer!: (result: unknown) => void;
    const answered = new Promise<unknown>((resolve) => (answer = resolve));
    const computer = environments.environments[0]!;
    const { serverConfig } = computer;
    Object.assign(computer, {
      serverConfig: {
        providers: [],
        settings: DEFAULT_SERVER_SETTINGS,
        environment: { capabilities: { questionAttachments: true } },
      },
    });
    useComposerDraftStore.getState().clearComposerContent(other!);
    await answerQuestion(open, "Only today");
    state.answer = answered;
    const { environmentId } = other!;
    const attached = questionAttachmentDraftId(
      environmentId,
      other!.threadId,
      question.requestId,
      "which",
    );
    const picturesOf = (target: DraftId | ScopedThreadRef) =>
      useComposerDraftStore
        .getState()
        .getComposerDraft(target)
        ?.images.map(({ id }) => id) ?? [];
    await act(async () => {
      useAttachmentUploadStore.setState({
        uploadsByImageId: {
          screenshot: { status: "ready", environmentId, attachmentId: "uploaded" },
        },
      });
      useComposerDraftStore.getState().addImages(attached, [screenshot()]);
    });
    await press();
    expect(state.sent).toMatchObject([{ attachmentsByQuestionId: { which: [{}] } }]);

    // The question closes before the reply to this window's answer is here.
    const detail = details.get(other!.threadId)!;
    details.set(other!.threadId, {
      projection: {
        ...detail.projection,
        runtimeRequests: [
          { id: question.requestId, kind: "user_input", status: "resolved" } as never,
        ],
        turnItems: [
          {
            type: "user_input_request",
            requestId: question.requestId,
            questions: question.questions,
          } as never,
        ],
      },
    });
    await act(async () => ask(other!, []));
    await open(other!);
    await act(async () =>
      answer(
        outcome === "accepted"
          ? AsyncResult.success({ sequence: 1 })
          : AsyncResult.failure(Cause.fail(new Error("This was already answered."))),
      ),
    );
    expect(picturesOf(other!)).toEqual(outcome === "accepted" ? [] : ["screenshot"]);
    // Nothing of a closed question stays behind.
    expect(picturesOf(attached)).toEqual([]);
    await unmount();
    Object.assign(computer, { serverConfig });
  },
);

it("does not put a failed message behind a question of a chat that is no longer shown", async () => {
  const chat = other!;
  const { open, press, unmount } = view();
  const toast = vi.spyOn(toastManager, "add");
  let answer!: (result: unknown) => void;
  const answered = new Promise<unknown>((resolve) => (answer = resolve));
  Object.assign(state, { answer: answered });
  useComposerDraftStore.getState().setPrompt(chat, "use the staging data");
  await open(chat);
  await press();
  await act(async () => ask(chat, [question]));
  await open(first!);
  toast.mockClear();
  await act(async () => answer(AsyncResult.failure(Cause.fail(new Error("Not allowed.")))));

  expect(toast.mock.calls.map(([shown]) => shown.actionProps?.children)).toEqual(["Copy message"]);
  expect(useComposerDraftStore.getState().getComposerDraft(chat)?.prompt ?? "").toBe("");
  toast.mockRestore();
  await unmount();
});

it("does not double a typed answer when a code comment was added and an option is picked", async () => {
  const { open, unmount } = view();
  await answerQuestion(open, "Only today");
  const store = useComposerDraftStore.getState();
  await act(async () => {
    store.addReviewComment(other!, {
      id: "comment",
      sectionId: "changes",
      sectionTitle: "Changes",
      filePath: "a.ts",
      startIndex: 0,
      endIndex: 0,
      rangeLabel: "L1",
      text: "Look here",
      diff: "+a",
    });
  });
  await act(async () => {
    state.composer!.onSelectActivePendingUserInputOption("which", "Today's");
  });
  expect(store.getComposerDraft(other!)?.prompt.match(/Only today/g)).toHaveLength(1);
  await unmount();
});

function allowScheduling() {
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { addEventListener() {}, removeEventListener() {} },
  });
  const getAtom = appAtomRegistry.get.bind(appAtomRegistry);
  const configs = new Map([
    [first!.environmentId, { scheduledMessages: true, environment: { capabilities: {} } }],
  ]);
  const schedulePermissionAtom = serverEnvironment.upsertScheduledTask.permissionAtom(
    first!.environmentId,
  );
  return vi
    .spyOn(appAtomRegistry, "get")
    .mockImplementation(((atom: unknown) =>
      atom === environmentServerConfigsAtom
        ? configs
        : atom === schedulePermissionAtom
          ? true
          : getAtom(atom as never)) as typeof appAtomRegistry.get);
}

it("a window opened as Schedule confirms cannot bring the scheduled prompt back", async () => {
  const configSpy = allowScheduling();
  const { open, unmount } = view();
  const prompt = "Check the build tomorrow";
  useComposerDraftStore.getState().setPrompt(first!, prompt);
  flushDrafts();
  try {
    await open(first!);
    await act(async () => {
      await state.composer!.onScheduleMessage(
        "2027-01-08T14:00:00.000Z",
        CommandId.make("scheduled"),
      );
    });
    const current = () => useComposerDraftStore.getState().getComposerDraft(first!)?.prompt;
    expect(current()).toBeFalsy();
    // A new window reads the saved copy before the debounce for normal typing fires.
    await act(async () => {
      await useComposerDraftStore.persist.rehydrate();
    });
    expect(current()).toBeFalsy();
  } finally {
    configSpy.mockRestore();
    await unmount();
  }
});

it("reuses the draft thread creation commandId when reopening Schedule after a lost reply", async () => {
  const configSpy = allowScheduling();
  const draftId = DraftId.make("draft-schedule-retry");
  const draftThreadId = ThreadId.make("thread-draft-schedule-retry");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(first!.environmentId, project.id), draftId, {
    threadId: draftThreadId,
  });
  store.setPrompt(draftId, "Check nightly logs");
  state.answer = Promise.resolve(AsyncResult.failure(Cause.fail(new Error("Connection dropped"))));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <RouterContextProvider router={router}>
            <ChatView
              routeKind="draft"
              environmentId={first!.environmentId}
              threadId={draftThreadId}
              draftId={draftId}
            />
          </RouterContextProvider>
        </RegistryContext.Provider>,
      ),
    );
    await expect(
      state.composer!.onScheduleMessage(
        "2027-01-08T14:00:00.000Z",
        CommandId.make("dialog-open-1"),
      ),
    ).rejects.toThrow("Connection dropped");
    await expect(
      state.composer!.onScheduleMessage(
        "2027-01-08T15:00:00.000Z",
        CommandId.make("dialog-open-2"),
      ),
    ).rejects.toThrow("Connection dropped");
    const createCommandIds = state.sent
      .filter((input): input is { threadId: string; commandId: string } => {
        return typeof input === "object" && input !== null && "projectId" in input;
      })
      .map((input) => input.commandId);
    expect(createCommandIds).toHaveLength(2);
    expect(createCommandIds[0]).toBe(createCommandIds[1]);
  } finally {
    configSpy.mockRestore();
    await act(async () => root.unmount());
  }
});

it("opens Repeat in the chat's own window and keeps the words when cancelled", async () => {
  Element.prototype.getAnimations = () => [];
  const role = vi.spyOn(windowRole, "isChatWindow").mockReturnValue(true);
  // Only the path would reach the main window. It cannot see this window's message.
  const navigate = vi.spyOn(router, "navigate").mockResolvedValue(undefined);
  const { open, unmount } = view();
  const store = useComposerDraftStore.getState();
  const prompt = "Check new builds";
  store.setPrompt(other!, prompt);
  try {
    await open(other!);
    await act(async () => state.composer!.onRepeatMessage("07:30"));
    await act(async () => vi.dynamicImportSettled());
    expect(document.querySelector<HTMLTextAreaElement>("#scheduled-task-prompt")?.value).toBe(
      prompt,
    );
    expect(document.querySelector<HTMLInputElement>("#scheduled-task-time")?.value).toBe("07:30");
    await act(async () =>
      [...document.querySelectorAll("button")]
        .find((button) => button.textContent === "Cancel")!
        .click(),
    );
    expect(document.querySelector("#scheduled-task-prompt")).toBeNull();
    expect(store.getComposerDraft(other!)?.prompt).toBe(prompt);
    expect(navigate).not.toHaveBeenCalled();
    expect(state.sent).toEqual([]);
  } finally {
    await unmount();
    role.mockRestore();
    navigate.mockRestore();
  }
});

it("keeps a named account and worktree when repeating a new chat", async () => {
  const draftId = DraftId.make("repeat-draft");
  const threadId = ThreadId.make("repeat-chat");
  const environmentId = other!.environmentId;
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(environmentId, project.id), draftId, {
    threadId,
    envMode: "worktree",
    branch: "release",
    startFromOrigin: true,
  });
  store.setModelSelection(draftId, threads[0]!.modelSelection, {
    explicit: true,
    accountPinned: true,
  });
  store.setPrompt(draftId, "Check the build");
  const root = createRoot(document.createElement("div"));
  const navigate = vi.spyOn(router, "navigate").mockResolvedValue(undefined);
  try {
    await act(async () =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <RouterContextProvider router={router}>
            <ChatView
              routeKind="draft"
              environmentId={environmentId}
              threadId={threadId}
              draftId={draftId}
            />
          </RouterContextProvider>
        </RegistryContext.Provider>,
      ),
    );
    await act(async () => state.composer!.onRepeatMessage("07:30"));
    const entry = navigate.mock.lastCall?.[0].state;
    const message = getRepeatedMessage(
      typeof entry === "object" ? entry.repeatedMessageId : undefined,
    );
    expect(message?.environmentId).toBe(environmentId);
    expect(repeatedMessageDraft(message!)).toMatchObject({
      accountPinned: true,
      workspaceMode: "worktree",
      baseRef: "release",
      startFromOrigin: true,
      prompt: "Check the build",
      timeOfDay: "07:30",
      threadId: "",
    });
    expect(JSON.stringify(entry)).not.toContain("Check the build");
    expect(state.sent).toEqual([]);
  } finally {
    clearRepeatedMessage();
    navigate.mockRestore();
    await act(async () => root.unmount());
  }
});

it("warns when starting a plan in a new chat goes unanswered and retries the same chat", async () => {
  const { open, unmount } = view();
  const toast = vi.spyOn(toastManager, "add");
  Object.assign(state, {
    resting: false,
    plan: true,
    answer: Promise.resolve(AsyncResult.failure(Cause.interrupt())),
  });
  try {
    await open(other!);
    toast.mockClear();
    const start = () => act(async () => state.composer!.onImplementPlanInNewThread());
    await start();
    await start();
    const attempts = state.sent.filter(
      (input): input is { projectId: string; threadId: string } =>
        typeof input === "object" && input !== null && "projectId" in input,
    );
    expect(attempts).toHaveLength(2);
    expect(attempts[1]!.threadId).toBe(attempts[0]!.threadId);
    expect(toast.mock.calls.map(([notice]) => notice)).toMatchObject([
      { type: "warning", description: expect.stringMatching(/chat/i) },
      { type: "warning", description: expect.stringMatching(/chat/i) },
    ]);
  } finally {
    toast.mockRestore();
    await unmount();
  }
});
