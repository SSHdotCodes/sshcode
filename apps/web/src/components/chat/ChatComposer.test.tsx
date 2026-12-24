// @vitest-environment jsdom
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type WorkflowDefinition,
} from "@t3tools/contracts";
import {
  createRootRoute,
  createRouter,
  createMemoryHistory,
  RouterContextProvider,
} from "@tanstack/react-router";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const workflows = vi.hoisted(() => {
  let list: ReadonlyArray<unknown> = [];
  const listeners = new Set<() => void>();
  return {
    phase: vi.fn<(name: "render" | "commit") => void>(),
    read: () => list,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** The server's list arrives. */
    load: (next: ReadonlyArray<unknown>) => {
      list = next;
      for (const listener of listeners) listener();
    },
  };
});

// The composer checks the session's grant at the moment it sends; there is no session here.
const session = vi.hoisted(() => ({ granted: true, pending: false }));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  readEnvironmentScope: () => session.granted,
  useEnvironmentScopesPending: () => session.pending,
}));
// Idle work would land between two asserted renders whenever the machine is busy.
vi.mock("../../lib/idleWork", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/idleWork")>()),
  whenIdle: (work: () => void) => work(),
}));
vi.mock("../workflows/workflowsBeta", () => ({ useWorkflowsBeta: () => true }));
vi.mock("../workflows/useWorkflows", async (importOriginal) => {
  const { useLayoutEffect, useSyncExternalStore } = await import("react");
  return {
    ...(await importOriginal<typeof import("../workflows/useWorkflows")>()),
    useWorkflowsState: () => {
      workflows.phase("render");
      useLayoutEffect(() => {
        workflows.phase("commit");
      });
      return {
        state: {
          version: 1,
          workflows: useSyncExternalStore(workflows.subscribe, workflows.read),
          runs: [],
        },
        loading: false,
        error: null,
        canEdit: true,
      };
    },
  };
});

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { ChatComposer, ComposerFooterModeControls, type ChatComposerProps } from "./ChatComposer";
import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";
import { runtimeModeConfig } from "./runtimeModeConfig";
import { KeptChatPane } from "./KeptChatPane";

const environmentId = EnvironmentId.make("local");
const draftId = DraftId.make("new-chat");
const deploy: WorkflowDefinition = {
  version: 1,
  id: "deploy" as WorkflowDefinition["id"],
  name: "Deploy review",
  description: "",
  rootNodeId: null,
  nodes: [],
  edges: [],
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
};

const noop = () => {};
const props: ChatComposerProps = {
  composerDraftTarget: draftId,
  environmentId,
  canOperateThread: true,
  attachmentUploadsCapabilityKnown: true,
  supportsAttachmentUploads: true,
  supportsQuestionAttachments: false,
  maxFileAttachmentBytes: null,
  routeKind: "draft",
  routeThreadRef: { environmentId, threadId: ThreadId.make("new-chat") },
  draftId,
  multipleModelSelections: null,
  supportsMultipleModels: false,
  onMultipleModelSelectionsChange: noop,
  activeThreadId: null,
  activeThreadEnvironmentId: undefined,
  threadStarted: false,
  hasThreadShell: false,
  threadShellStarted: false,
  threadTitle: undefined,
  threadSubagentsEnabled: undefined,
  runtimeProviderInstanceId: undefined,
  runtimeActiveRunId: null,
  hasEarlierPrompts: false,
  hasTimelineEntries: false,
  readPromptHistoryMessages: () => [],
  isServerThread: false,
  isLocalDraftThread: true,
  forceExpandedOnMobile: false,
  projectSelectionRequired: false,
  phase: "ready",
  followUpRunning: false,
  canInterrupt: false,
  canSteer: false,
  isConnecting: false,
  isSendBusy: false,
  canResume: false,
  sendDisabledReason: null,
  isPreparingWorktree: false,
  isCompacting: false,
  bannerItems: [],
  environmentUnavailable: null,
  pendingRequestsHydrated: false,
  activePendingApproval: null,
  pendingApprovals: [],
  pendingUserInputs: [],
  activePendingProgress: null,
  activePendingResolvedAnswers: null,
  activePendingIsResponding: false,
  activePendingDraftAnswers: {},
  activePendingQuestionIndex: 0,
  respondingRequestIds: [],
  showPlanFollowUpPrompt: false,
  activeProposedPlan: null,
  activeTasksProgress: null,
  activeTaskSteps: null,
  threadSyncPhase: null,
  runtimeMode: "full-access",
  interactionMode: "default",
  lockedProvider: null,
  providerStatuses: [],
  providerCatalogKnown: true,
  activeProjectDefaultModelSelection: null,
  activeThreadModelSelection: null,
  autoModelOffered: false,
  autoModelOpensChat: false,
  autoModelSelected: false,
  onSelectAutoModel: noop,
  onAutoOfferSeen: noop,
  activeProjectId: null,
  activeContextWindow: null,
  compactThreadUnavailable: true,
  compactDisabled: true,
  compactDisabledReason: null,
  resolvedTheme: "light",
  settings: DEFAULT_UNIFIED_SETTINGS,
  keybindings: [],
  terminalOpen: false,
  gitCwd: null,
  pullRequestProjectId: null,
  pullRequestRepository: null,
  threadPullRequests: undefined,
  restingControlsHost: null,
  restingControlsHaveLeadingContext: false,
  onRestingControlsVisibilityChange: noop,
  getTimelineScrollableNode: () => null,
  isTimelineAtLogicalEnd: () => true,
  timelineOverflows: false,
  onComposerOverlayHeightChange: noop,
  onRestingChange: noop,
  promptRef: { current: "" },
  composerImagesRef: { current: [] },
  composerFilesRef: { current: [] },
  composerTerminalContextsRef: { current: [] },
  composerRef: createRef(),
  onPageScrollKeyDown: noop,
  onPageScrollKeyUp: noop,
  onPageScrollRelease: noop,
  editingQueuedAttachments: null,
  onRemoveEditingQueuedAttachment: noop,
  onCompactContext: noop,
  onSend: noop,
  onScheduleMessage: async () => {},
  onManageScheduledMessages: noop,
  canScheduleMessage: false,
  scheduleUnavailableReason: null,
  onResume: noop,
  onInterrupt: noop,
  onImplementPlanInNewThread: noop,
  onRespondToApproval: async () => undefined,
  onSelectActivePendingUserInputOption: noop,
  onAdvanceActivePendingUserInput: noop,
  onDismissActivePendingUserInput: noop,
  onPreviousActivePendingUserInputQuestion: noop,
  onChangeActivePendingUserInputCustomAnswer: noop,
  onProviderModelSelect: noop,
  onOpenProviderSetup: noop,
  getModelDisabledReason: () => null,
  toggleInteractionMode: noop,
  handleRuntimeModeChange: noop,
  handleInteractionModeChange: noop,
  focusComposer: noop,
  scheduleComposerFocus: noop,
  setThreadError: noop,
  onExpandImage: noop,
  onFileOpen: noop,
};

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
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
  // jsdom has no font loading API; the composer listens for late font loads.
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { addEventListener() {}, removeEventListener() {} },
  });
  // jsdom does no layout or animation; the menu scrolls its highlighted row into view and its
  // scroll area asks for running animations.
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: () => {},
  });
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    value: () => [],
  });
  workflows.load([]);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  Object.assign(session, { granted: true, pending: false });
  vi.useRealTimers();
  host.remove();
  Reflect.deleteProperty(document, "fonts");
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  Reflect.deleteProperty(Element.prototype, "getAnimations");
  vi.unstubAllGlobals();
});

it("offers a workflow in the @ menu as soon as the workflows load", async () => {
  useComposerDraftStore.getState().setPrompt(draftId, "@deploy");
  await act(async () => root.render(<ChatComposer {...props} />));
  const editor = () => host.querySelector('[role="textbox"][aria-label="Message"]');
  expect(editor()).not.toBeNull();
  // Nothing matches yet, so the editor points at no suggestion.
  expect(editor()?.getAttribute("aria-activedescendant")).toBeNull();

  // The list arrives while "@deploy" is still what is typed: no further keystroke.
  await act(async () => workflows.load([deploy]));

  expect(editor()?.getAttribute("aria-activedescendant") ?? "").toContain("workflow%3Adeploy");
  expect(document.body.textContent).toContain("Deploy review");
});

it("names the permission mode only when the chat is not in the default mode", async () => {
  const modes = (["approval-required", "auto", "full-access"] as const).map((mode) => ({
    mode,
    ...runtimeModeConfig[mode],
  }));
  const render = (runtimeMode: (typeof modes)[number]["mode"]) =>
    act(async () =>
      root.render(
        <ComposerFooterModeControls
          showInteractionModeToggle={false}
          interactionMode="default"
          runtimeMode={runtimeMode}
          providerDriver={ProviderDriverKind.make("codex")}
          defaultRuntimeMode="full-access"
          runtimeModeOptions={modes}
          onToggleInteractionMode={() => undefined}
          onRuntimeModeChange={() => undefined}
        />,
      ),
    );
  const control = () => host.querySelector('[data-composer-shortcut="composer.mode"]');
  const label = () => control()?.querySelector("[data-composer-control-label]") ?? null;

  await render("full-access");
  expect(control()).not.toBeNull();
  expect(label()).toBeNull();

  await render("approval-required");
  expect(label()?.textContent).toBe(runtimeModeConfig["approval-required"].label);
});

it.each([
  [
    "Codex inline picker",
    ComposerFooterModeControls,
    "codex",
    "Codex sandbox: commands can read, not write.",
  ],
  [
    "Claude overflow picker",
    CompactComposerControlsMenu,
    "claudeAgent",
    "Approvals only; SSHCode adds no OS sandbox.",
  ],
] as const)("shows the enforcement line in the %s", async (_, Picker, driver, line) => {
  await act(async () =>
    root.render(
      <Picker
        showInteractionModeToggle={false}
        interactionMode="default"
        runtimeMode="approval-required"
        providerDriver={ProviderDriverKind.make(driver)}
        runtimeModeOptions={[
          { mode: "approval-required", ...runtimeModeConfig["approval-required"] },
          { mode: "full-access", ...runtimeModeConfig["full-access"] },
        ]}
        onToggleInteractionMode={noop}
        onRuntimeModeChange={noop}
      />,
    ),
  );

  const trigger = host.querySelector<HTMLButtonElement>('[data-composer-shortcut="composer.mode"]');
  expect(trigger).not.toBeNull();
  await act(async () => trigger?.click());

  const options = [...document.querySelectorAll('[role="option"], [role="menuitemradio"]')];
  const supervised = options.find((option) => option.textContent?.includes("Supervised"));
  expect(supervised?.textContent).toContain(runtimeModeConfig["approval-required"].description);
  expect(supervised?.textContent).toContain(line);
});

it("opens for a live question without replaying the entrance when switching back", async () => {
  const question = {
    id: "confirm",
    header: "Confirm approach",
    question: "Which approach should I use?",
    options: [{ label: "Incremental", description: "One module at a time" }],
    multiSelect: false,
  };
  const request = {
    requestId: RuntimeRequestId.make("choose-approach"),
    createdAt: "2026-11-01T00:00:00.000Z",
    questions: [question],
    responseCapability: "live" as const,
    dismissible: false,
  };
  const firstThread = ThreadId.make("first");
  const otherThread = ThreadId.make("other");
  const renderComposer = async (
    threadId: ThreadId,
    pendingRequestsHydrated: boolean,
    pendingUserInputs: ChatComposerProps["pendingUserInputs"] = [],
    hidden = false,
  ) => {
    const routeThreadRef = { environmentId, threadId };
    await act(async () =>
      root.render(
        <KeptChatPane hidden={hidden}>
          <section>
            <ChatComposer
              {...props}
              routeKind="server"
              routeThreadRef={routeThreadRef}
              composerDraftTarget={routeThreadRef}
              activeThreadId={threadId}
              activeThreadEnvironmentId={environmentId}
              isServerThread
              isLocalDraftThread={false}
              pendingRequestsHydrated={pendingRequestsHydrated}
              pendingUserInputs={pendingUserInputs}
            />
          </section>
        </KeptChatPane>,
      ),
    );
  };
  const drawer = () => host.querySelector('[data-chat-composer-top-drawer-state="open"]');
  const animatedDrawer = () => drawer()?.classList.contains("motion-safe:starting:grid-rows-[0fr]");

  await renderComposer(firstThread, true);
  await renderComposer(firstThread, true, [request]);
  expect(animatedDrawer()).toBe(true);

  const liveDrawer = drawer();
  await renderComposer(firstThread, true, [request], true);
  await renderComposer(firstThread, true, [request]);
  expect(drawer()).toBe(liveDrawer);
  expect(animatedDrawer()).toBe(false);

  await renderComposer(otherThread, true);
  await renderComposer(firstThread, false);
  expect(drawer()).toBeNull();
  await renderComposer(firstThread, true, [request]);
  expect(drawer()?.textContent).toContain(question.question);
  expect(animatedDrawer()).toBe(false);
});

it("closes the tasks drawer when returning to the same kept chat", async () => {
  const threadId = ThreadId.make("tasks");
  const target = { environmentId, threadId };
  const show = (hidden: boolean) =>
    act(async () =>
      root.render(
        <KeptChatPane hidden={hidden}>
          <ChatComposer
            {...props}
            routeKind="server"
            activeThreadId={threadId}
            routeThreadRef={target}
            composerDraftTarget={target}
            isServerThread
            isLocalDraftThread={false}
            activeTasksProgress={{ step: "Build", completedSteps: 0, totalSteps: 1 }}
            activeTaskSteps={[{ step: "Build", status: "inProgress" }]}
          />
        </KeptChatPane>,
      ),
    );
  const tasks = () => host.querySelector("[data-composer-tasks-list]");
  await show(false);
  const editor = host.querySelector('[role="textbox"]');
  await act(async () =>
    host.querySelector<HTMLButtonElement>("[data-composer-tasks-badge]")!.click(),
  );
  expect(tasks()).not.toBeNull();
  await show(true);
  await show(false);
  expect(host.querySelector('[role="textbox"]')).toBe(editor);
  expect(tasks()).toBeNull();
});

it("clears a provider input error on returning without changing the draft", async () => {
  const target = DraftId.make("validation");
  const show = (hidden: boolean) =>
    act(async () =>
      root.render(
        <KeptChatPane hidden={hidden}>
          <ChatComposer {...props} draftId={target} composerDraftTarget={target} />
        </KeptChatPane>,
      ),
    );
  await show(false);
  await act(async () => {
    props.composerRef.current!.validateProviderInput(
      "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1),
    );
  });
  expect(host.textContent).toContain("over the");
  await show(true);
  await show(false);
  expect(host.textContent).not.toContain("over the");
});

it("removes a kept draft's slash menu from the document while its pane is hidden", async () => {
  const target = DraftId.make("slash");
  useComposerDraftStore.getState().setPrompt(target, "/");
  const show = (hidden: boolean) =>
    act(async () =>
      root.render(
        <KeptChatPane hidden={hidden}>
          <ChatComposer {...props} draftId={target} composerDraftTarget={target} />
        </KeptChatPane>,
      ),
    );
  const menu = () => document.querySelector("[data-composer-command-drawer]");
  await show(false);
  expect(menu()).not.toBeNull();
  await show(true);
  expect(menu()).toBeNull();
  await show(false);
  expect(menu()).not.toBeNull();
});

it("commits a plain draft keystroke without a render-phase retry", async () => {
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const target = DraftId.make("typing");
  useComposerDraftStore.getState().setPrompt(target, "a");
  await act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <ChatComposer {...props} draftId={target} composerDraftTarget={target} />
      </RouterContextProvider>,
    ),
  );
  // A setter in the render path runs the entire composer again before the
  // first commit. The existing workflows hook sees both attempts.
  workflows.phase.mockClear();
  await act(async () => useComposerDraftStore.getState().setPrompt(target, "ab"));
  expect(host.querySelector('[role="textbox"]')?.textContent).toBe("ab");
  expect(workflows.phase.mock.calls.slice(0, 2)).toEqual([["render"], ["commit"]]);
});

it("leaves no update waiting after a keystroke", async () => {
  // Each leftover update queues behind the next key, and React throws "Maximum update depth
  // exceeded" once 50 keys arrive without a gap, as dictation tools type them.
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const target = DraftId.make("burst");
  useComposerDraftStore.getState().setPrompt(target, "a");
  // Hold the debounces. On a busy machine the ones from the first keystroke come due before
  // the measured one and set an unchanged value, which React re-renders once for later.
  vi.useFakeTimers();
  await act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <ChatComposer {...props} draftId={target} composerDraftTarget={target} />
      </RouterContextProvider>,
    ),
  );
  await act(async () => useComposerDraftStore.getState().setPrompt(target, "ab"));
  workflows.phase.mockClear();
  await act(async () => useComposerDraftStore.getState().setPrompt(target, "abc"));
  expect(host.querySelector('[role="textbox"]')?.textContent).toBe("abc");
  expect(workflows.phase.mock.calls).toEqual([["render"], ["commit"]]);
});

it("schedules a message from the dialog without also sending the draft now", async () => {
  useComposerDraftStore.getState().setPrompt(draftId, "send me later");
  const onSend = vi.fn();
  const onScheduleMessage = vi.fn(async () => {});
  // Scheduling is offered only with a model to run it.
  const instanceId = ProviderInstanceId.make("codex");
  const provider = {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" as const },
    status: "ready" as const,
    checkedAt: "2026-12-17T00:00:00.000Z",
    version: null,
    models: [{ slug: "gpt", name: "GPT", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
  await act(async () =>
    root.render(
      <ChatComposer
        {...props}
        canScheduleMessage
        providerStatuses={[provider]}
        onSend={onSend}
        onScheduleMessage={onScheduleMessage}
      />,
    ),
  );
  const find = (selector: string, text: string) =>
    [...document.querySelectorAll<HTMLElement>(selector)].find((element) =>
      element.textContent?.includes(text),
    )!;
  await act(async () => host.querySelector<HTMLElement>('[aria-label="Add menu"]')!.click());
  await act(async () => find('[role="menuitem"]', "Schedule message").click());
  await act(async () => find('button[type="submit"]', "Schedule message").click());
  expect(onScheduleMessage).toHaveBeenCalledOnce();
  // The dialog is a portal, so its form submit bubbles to the composer's form in React.
  expect(onSend).not.toHaveBeenCalled();
  useComposerDraftStore.getState().setPrompt(draftId, "");
});

it("passes a message on while the computer has yet to say what this window may do", async () => {
  useComposerDraftStore.getState().setPrompt(draftId, "Written before the server is up");
  const send = vi.fn();
  const provider = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    auth: { status: "authenticated" as const },
    status: "ready" as const,
    checkedAt: "2026-12-24T00:00:00.000Z",
    version: null,
    models: [{ slug: "opus", name: "Opus", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
  const render = () =>
    act(async () =>
      root.render(
        <ChatComposer
          {...props}
          providerStatuses={[provider]}
          canOperateThread={session.granted}
          onSend={send}
        />,
      ),
    );
  const sendButton = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;

  Object.assign(session, { granted: false, pending: true });
  await render();
  expect(sendButton().disabled).toBe(false);
  await act(async () => sendButton().click());
  expect(send).toHaveBeenCalledOnce();

  // An answer that says no still stops it.
  session.pending = false;
  await render();
  expect(sendButton().disabled).toBe(true);
  await act(async () => sendButton().closest("form")!.requestSubmit());
  expect(send).toHaveBeenCalledOnce();
});
