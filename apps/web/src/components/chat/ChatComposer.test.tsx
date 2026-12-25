// @vitest-environment jsdom
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type ServerProvider,
  type WorkflowDefinition,
} from "@t3tools/contracts";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import {
  createRootRoute,
  createRouter,
  createMemoryHistory,
  RouterContextProvider,
} from "@tanstack/react-router";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import type { Editor } from "@tiptap/core";
import { act, createRef, Fragment, useState, type ReactNode } from "react";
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
  readPreparedConnection: () => ({ httpBaseUrl: "http://other.test" }),
  useEnvironmentScopesPending: () => session.pending,
}));
// Idle work would land between two asserted renders whenever the machine is busy.
vi.mock("../../lib/idleWork", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/idleWork")>()),
  whenIdle: (work: () => void) => work(),
}));
// jsdom measures nothing, so the model list would draw no rows.
vi.mock("@legendapp/list/react", () => ({
  LegendList: ({
    data,
    renderItem,
  }: {
    readonly data: readonly string[];
    readonly renderItem: (row: { item: string; index: number }) => ReactNode;
  }) => data.map((item, index) => <Fragment key={item}>{renderItem({ item, index })}</Fragment>),
}));
const { confirm } = vi.hoisted(() => ({ confirm: vi.fn(async () => false) }));
vi.mock("~/confirmDialog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/confirmDialog")>()),
  requestConfirmDialog: confirm,
}));
const download = vi.hoisted(() => ({ fetch: vi.fn<() => Promise<Response>>() }));
vi.mock("../../lib/environmentFetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/environmentFetch")>()),
  environmentFetch: download.fetch,
}));
// Pictures prepare when a test says so; everything else runs on the computer the chat is on.
const pictures = vi.hoisted(() => ({
  prepare: null as null | ((file: File) => Promise<{ ok: true; file: File; recompressed: false }>),
  read: null as null | (() => Promise<string>),
}));
vi.mock("../../lib/imageCompression", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../lib/imageCompression")>();
  return {
    ...original,
    prepareImageForAttachment: (...args: Parameters<typeof original.prepareImageForAttachment>) =>
      pictures.prepare?.(args[0]) ?? original.prepareImageForAttachment(...args),
    readFileAsDataUrl: (file: Blob) => pictures.read?.() ?? original.readFileAsDataUrl(file),
  };
});
const { verifyStashed } = vi.hoisted(() => ({
  verifyStashed: vi.fn(async (): Promise<{ status: string }> => ({ status: "verified" })),
}));
vi.mock("../../lib/attachmentUploadQueue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/attachmentUploadQueue")>()),
  verifyStashedAttachmentUpload: verifyStashed,
}));
vi.mock("./folderDrop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./folderDrop")>()),
  folderDropTarget: () => "local",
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

import {
  type ComposerThreadTarget,
  DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { assetEnvironment } from "../../state/assets";
import { orchestrationEnvironment } from "../../state/orchestration";
import {
  fileContextReference,
  imageContextReference,
  reviewCommentContextRecord,
  reviewCommentContextReference,
  threadContextRecord,
  threadContextReference,
} from "../../lib/composerContextRecords";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { derivePendingUserInputProgress } from "../../pendingUserInput";
import {
  setPendingUserInputComposerAnswer,
  usePendingUserInputDraftStore,
} from "../../pendingUserInputDraftStore";
import { type PromptStashEntry, usePromptStashStore } from "../../promptStashStore";
import {
  ChatComposer,
  type ChatComposerHandle,
  ComposerFooterModeControls,
  type ChatComposerProps,
} from "./ChatComposer";
import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";
import { toastManager } from "../ui/toast";
import { THREAD_CONTEXT_DROP_EVENT } from "./threadContextDrag";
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
  threadSyncFailed: false,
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
  editingQueuedContextRecords: new Map(),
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
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(),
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
  Reflect.deleteProperty(Range.prototype, "getClientRects");
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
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

it("offers to set up an agent when none is usable, not the settings of one that is switched off", async () => {
  const openSetup = vi.fn();
  const missing = (driver: string, extra: Partial<ServerProvider> = {}): ServerProvider => ({
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    checkedAt: "2026-12-24T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...extra,
  });
  await act(async () =>
    root.render(
      <ChatComposer
        {...props}
        providerStatuses={[
          missing("cursor", {
            enabled: false,
            status: "disabled",
            setup: { canAuthenticate: true, canInstall: false },
          }),
          missing("codex"),
          missing("claudeAgent"),
        ]}
        onOpenProviderSetup={openSetup}
      />,
    ),
  );
  const setUp = host.querySelector<HTMLButtonElement>('[data-chat-provider-unavailable="true"]');
  expect(setUp?.textContent).toBe("Set up an agent");
  await act(async () => setUp?.click());
  expect(openSetup).toHaveBeenCalledWith("codex");
  // The computer is connected, so the send button names what is missing instead.
  expect(host.querySelector('[aria-label="Computer disconnected"]')).toBeNull();
  expect(host.querySelector('[aria-label="Set up an agent first"]')).not.toBeNull();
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

  // An answer takes the pressed button away; the keyboard goes on in the message box.
  const option = [...drawer()!.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Incremental"),
  )!;
  option.focus();
  await renderComposer(firstThread, true);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Message");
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
          sendDisabledReason={session.granted || session.pending ? null : "Not allowed here."}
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

  // An answer that says no still stops it, and Enter says why.
  session.pending = false;
  await render();
  expect(sendButton().disabled).toBe(true);
  const say = vi.spyOn(toastManager, "add").mockReturnValue("notice");
  await act(async () => sendButton().closest("form")!.requestSubmit());
  expect(send).toHaveBeenCalledOnce();
  expect(say).toHaveBeenCalledWith(expect.objectContaining({ description: "Not allowed here." }));
  say.mockRestore();
});

it("brings the effort chosen before to a model added with Shift-click", async () => {
  const instanceId = ProviderInstanceId.make("codex");
  const effort = [{ id: "reasoningEffort", value: "xhigh" }];
  const model = (slug: string, name: string) => ({
    slug,
    name,
    isCustom: false,
    capabilities: null,
  });
  const codex = {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" as const },
    status: "ready" as const,
    checkedAt: "2026-12-24T00:00:00.000Z",
    version: null,
    models: [model("gpt-first", "First model"), model("gpt-second", "Second model")],
    slashCommands: [],
    skills: [],
  };
  useComposerDraftStore
    .getState()
    .setStickyModelSelection({ instanceId, model: "gpt-second", options: effort });
  const change = vi.fn();
  await act(async () =>
    root.render(
      <ChatComposer
        {...props}
        providerStatuses={[codex]}
        activeThreadModelSelection={{ instanceId, model: "gpt-first" }}
        supportsMultipleModels
        multipleModelSelections={[{ instanceId, model: "gpt-first" }]}
        onMultipleModelSelectionsChange={change}
      />,
    ),
  );
  await act(async () =>
    host.querySelector<HTMLButtonElement>("[data-chat-provider-model-picker]")!.click(),
  );
  const row = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) =>
    option.textContent?.includes("Second model"),
  );
  expect(row).toBeDefined();
  await act(async () =>
    row!.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })),
  );

  expect(change).toHaveBeenLastCalledWith([
    { instanceId, model: "gpt-first" },
    { instanceId, model: "gpt-second", options: effort },
  ]);
});

it("removes a picture at once, and asks only when the text mentions it more than once", async () => {
  const threadId = ThreadId.make("remove-picture");
  const target = { environmentId, threadId };
  const add = (id: string, times: number) => {
    const file = new File([id], `${id}.png`, { type: "image/png" });
    const image = {
      type: "image" as const,
      id,
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      previewUrl: `blob:${id}`,
      file,
    };
    useComposerDraftStore.getState().addImage(target, image);
    const chip = formatInlineContextReference(imageContextReference(image));
    useComposerDraftStore.getState().setPrompt(target, `see ${`${chip} `.repeat(times)}`);
  };
  const images = () => useComposerDraftStore.getState().getComposerDraft(target)?.images ?? [];
  const remove = async (name: string) =>
    act(async () => host.querySelector<HTMLElement>(`[aria-label="Remove ${name}"]`)!.click());

  add("once", 1);
  await act(async () =>
    root.render(
      <ChatComposer
        {...props}
        routeKind="server"
        activeThreadId={threadId}
        routeThreadRef={target}
        composerDraftTarget={target}
        isServerThread
        isLocalDraftThread={false}
      />,
    ),
  );
  await remove("once.png");
  expect(confirm).not.toHaveBeenCalled();
  expect(images()).toEqual([]);

  await act(async () => add("twice", 2));
  await remove("twice.png");
  expect(confirm).toHaveBeenCalledOnce();
  expect(images()).toHaveLength(1);
  useComposerDraftStore.getState().removeImage(target, "twice");
});

const emptyRouter = () =>
  createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
const threadProps = (threadId: ThreadId) => {
  const target = { environmentId, threadId };
  return {
    routeKind: "server",
    activeThreadId: threadId,
    activeThreadEnvironmentId: environmentId,
    routeThreadRef: target,
    composerDraftTarget: target,
    isServerThread: true,
    isLocalDraftThread: false,
  } satisfies Partial<ChatComposerProps>;
};
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const draftOf = (target: ComposerThreadTarget) =>
  useComposerDraftStore.getState().getComposerDraft(target);
const stashKeybindings = compileResolvedKeybindingsConfig([
  { key: "ctrl+s", command: "composer.stash" },
]);
const pressStash = (from: EventTarget = window, repeat = false) =>
  act(async () => {
    from.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "s",
        ctrlKey: true,
        repeat,
        bubbles: true,
        cancelable: true,
      }),
    );
  });

it("stashes a mentioned chat with its prompt and brings both back in another chat", async () => {
  const first = threadProps(ThreadId.make("stash-from"));
  const second = threadProps(ThreadId.make("stash-to"));
  const mentioned = threadContextRecord(
    { environmentId, threadId: ThreadId.make("mentioned") },
    "Older chat",
  );
  const prompt = `compare with ${formatInlineContextReference(threadContextReference(mentioned))} first`;
  const store = useComposerDraftStore.getState();
  store.setPrompt(first.composerDraftTarget, prompt);
  store.addThreadContexts(first.composerDraftTarget, [mentioned], { appendReference: false });
  const router = emptyRouter();
  const show = (chat: ReturnType<typeof threadProps>) =>
    act(async () =>
      root.render(
        <RouterContextProvider router={router}>
          <ChatComposer
            {...props}
            {...chat}
            keybindings={stashKeybindings}
            promptRef={{ current: draftOf(chat.composerDraftTarget)?.prompt ?? "" }}
          />
        </RouterContextProvider>,
      ),
    );

  await show(first);
  await pressStash();
  // Nothing of the old chat may stay behind to travel with the next message.
  expect(draftOf(first.composerDraftTarget)).toBeNull();

  await act(async () => root.unmount());
  root = createRoot(host);
  await show(second);
  await pressStash();
  expect(draftOf(second.composerDraftTarget)).toMatchObject({
    prompt,
    threadContexts: [mentioned],
  });
});

it("stashes once while the key is held", async () => {
  const chat = threadProps(ThreadId.make("stash-held"));
  useComposerDraftStore.getState().setPrompt(chat.composerDraftTarget, "half a message");
  await act(async () =>
    root.render(
      <RouterContextProvider router={emptyRouter()}>
        <ChatComposer
          {...props}
          {...chat}
          keybindings={stashKeybindings}
          promptRef={{ current: "half a message" }}
        />
      </RouterContextProvider>,
    ),
  );
  await pressStash();
  await pressStash(window, true);
  // The repeat would have brought it straight back.
  expect(draftOf(chat.composerDraftTarget)).toBeNull();
  await pressStash();
  expect(draftOf(chat.composerDraftTarget)?.prompt).toBe("half a message");
});

it("adds no lines while Enter is still held after sending", async () => {
  const chat = threadProps(ThreadId.make("enter-held"));
  useComposerDraftStore.getState().setPrompt(chat.composerDraftTarget, "next");
  await act(async () =>
    root.render(<ChatComposer {...props} {...chat} promptRef={{ current: "next" }} />),
  );
  const enter = (init: KeyboardEventInit) =>
    act(async () => {
      host
        .querySelector('[contenteditable="true"]')!
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }),
        );
    });
  const lines = () => draftOf(chat.composerDraftTarget)?.prompt.split("\n").length;
  await enter({ repeat: true });
  expect(lines()).toBe(1);
  await enter({ repeat: true, shiftKey: true });
  expect(lines()).toBe(2);
});

it("leaves the prompt alone when the save key is pressed while typing in an open file", async () => {
  const chat = threadProps(ThreadId.make("stash-from-file"));
  useComposerDraftStore.getState().setPrompt(chat.composerDraftTarget, "half a message");
  await act(async () =>
    root.render(
      <ChatComposer
        {...props}
        {...chat}
        keybindings={stashKeybindings}
        promptRef={{ current: "half a message" }}
      />,
    ),
  );
  // The file editor types into a field inside a shadow root.
  const file = document.body.appendChild(document.createElement("div"));
  const field = file.attachShadow({ mode: "open" }).appendChild(document.createElement("textarea"));
  field.focus();
  await pressStash(file);
  expect(draftOf(chat.composerDraftTarget)?.prompt).toBe("half a message");

  file.remove();
  await pressStash(host.querySelector('[contenteditable="true"]')!);
  expect(draftOf(chat.composerDraftTarget)).toBeNull();
  usePromptStashStore.setState({ entries: [] });
});

const codeComment = {
  id: "comment",
  sectionId: "section",
  sectionTitle: "Changes",
  filePath: "a.ts",
  startIndex: 0,
  endIndex: 0,
  rangeLabel: "L1",
  text: "rename this",
  diff: "+a",
};

/** The composer with a live question open, wired to the answer store like the chat view. */
function QuestionComposer({
  answered = false,
  ...chat
}: ReturnType<typeof threadProps> & Partial<ChatComposerProps> & { answered?: boolean }) {
  const [promptRef] = useState(() => ({ current: "" }));
  const request = {
    requestId: RuntimeRequestId.make(`ask-${chat.activeThreadId}`),
    createdAt: "2026-11-01T00:00:00.000Z",
    questions: [
      {
        id: "how",
        header: "How",
        question: "How should I do it?",
        options: [{ label: "Slowly", description: "" }],
        multiSelect: false,
      },
    ],
    responseCapability: "live" as const,
    dismissible: true,
  };
  const answers =
    usePendingUserInputDraftStore((state) => state.answersByRequestKey[request.requestId]) ?? {};
  return (
    <ChatComposer
      {...props}
      {...chat}
      promptRef={promptRef}
      pendingRequestsHydrated
      pendingUserInputs={answered ? [] : [request]}
      activePendingProgress={
        answered ? null : derivePendingUserInputProgress(request.questions, answers, 0)
      }
      activePendingDraftAnswers={answers}
      onChangeActivePendingUserInputCustomAnswer={(_question, value) => {
        promptRef.current = value;
        setPendingUserInputComposerAnswer(
          chat.composerDraftTarget,
          request.requestId,
          request.questions[0]!,
          value,
        );
      }}
    />
  );
}
const editorText = () =>
  host.querySelector('[role="textbox"][aria-label="Message"]')?.textContent ?? null;

it("adds a stashed prompt to the answer shown while a question is open", async () => {
  const chat = threadProps(ThreadId.make("stash-question"));
  const stash = (id: string, prompt: string, records?: PromptStashEntry["records"]) =>
    usePromptStashStore.getState().stashEntry({
      id,
      createdAt: "2026-12-24T00:00:00.000Z",
      prompt,
      attachments: [],
      droppedImageNames: [],
      unreadableImageNames: [],
      ...(records ? { records } : {}),
    });
  const comment = reviewCommentContextRecord(codeComment);
  stash("review", "with a code comment", [comment]);
  stash("words", "the long plan I put away");
  const restore = async (id: string) => {
    await pressStash();
    const row = document.querySelector<HTMLElement>(`[data-stash-restore="${id}"]`);
    await act(async () => row!.click());
  };
  useComposerDraftStore.getState().setPrompt(chat.composerDraftTarget, "");
  await act(async () => root.render(<QuestionComposer {...chat} keybindings={stashKeybindings} />));

  await restore("words");
  expect(editorText()).toBe("the long plan I put away");
  expect(draftOf(chat.composerDraftTarget)?.prompt).toBe("the long plan I put away");

  // An answer cannot carry the comment, so the prompt is still there afterwards.
  await restore("review");
  expect(editorText()).toBe("the long plan I put away");
  expect(usePromptStashStore.getState().entries.map((entry) => entry.id)).toEqual(["review"]);
  usePromptStashStore.getState().takeEntry("review");
});

it("leaves a prompt in the stash when a question opens while its file is checked", async () => {
  const chat = threadProps(ThreadId.make("stash-file-question"));
  usePromptStashStore.getState().stashEntry({
    id: "with-file",
    createdAt: "2026-12-24T00:00:00.000Z",
    prompt: "read this first",
    attachments: [],
    files: [
      {
        id: "stashed-file",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        attachmentId: "upload",
        environmentId,
      },
    ],
    droppedImageNames: [],
    unreadableImageNames: [],
  });
  const checked = deferred<{ status: string }>();
  verifyStashed.mockReturnValueOnce(checked.promise);
  const promptRef = { current: "" };
  const render = (question: Partial<ChatComposerProps>) =>
    act(async () =>
      root.render(
        <ChatComposer
          {...props}
          {...chat}
          {...question}
          keybindings={stashKeybindings}
          promptRef={promptRef}
        />,
      ),
    );
  await render({});
  await pressStash();

  const questions = [
    { id: "how", header: "How", question: "How?", options: [], multiSelect: false },
  ];
  await render({
    pendingRequestsHydrated: true,
    pendingUserInputs: [
      {
        requestId: RuntimeRequestId.make("ask-stash-file"),
        createdAt: "2026-11-01T00:00:00.000Z",
        questions,
        responseCapability: "live",
        dismissible: true,
      },
    ],
    activePendingProgress: derivePendingUserInputProgress(questions, {}, 0),
  });
  await act(async () => checked.resolve({ status: "verified" }));

  // The box shows the answer now, and the next key would replace a prompt put behind it.
  expect(usePromptStashStore.getState().entries.map((entry) => entry.id)).toEqual(["with-file"]);
  expect(draftOf(chat.composerDraftTarget)?.prompt ?? "").toBe("");
  usePromptStashStore.getState().takeEntry("with-file");
});

it("adds an earlier prompt to the answer shown while a question is open", async () => {
  const chat = threadProps(ThreadId.make("earlier-question"));
  await act(async () =>
    root.render(
      <QuestionComposer
        {...chat}
        hasEarlierPrompts
        readPromptHistoryMessages={() => [
          { id: MessageId.make("sent"), role: "user", text: "run the checks again" } as never,
        ]}
      />,
    ),
  );
  await act(async () => host.querySelector<HTMLElement>('[aria-label="Add menu"]')!.click());
  const item = (text: string) =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"],[role="option"],button')].find(
      (element) => element.textContent?.includes(text),
    );
  await act(async () => item("Earlier prompts")!.click());
  await act(async () => item("run the checks again")!.click());
  expect(editorText()).toBe("run the checks again");
});

it("keeps what was typed since when a picture is ready only after leaving a new chat", async () => {
  const target = DraftId.make("late-picture");
  const file = new File(["png"], "shot.png", { type: "image/png" });
  const ready = deferred<{ ok: true; file: File; recompressed: false }>();
  pictures.prepare = () => ready.promise;
  pictures.read = async () => "data:image/png;base64,cG5n";
  const objectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:shot");
  const store = useComposerDraftStore.getState();
  store.setPrompt(target, "look at");
  const composer = createRef<ChatComposerHandle>();
  await act(async () =>
    root.render(
      <ChatComposer
        {...props}
        draftId={target}
        composerDraftTarget={target}
        activeThreadId={ThreadId.make("late-picture")}
        promptRef={{ current: "look at" }}
        composerRef={composer}
      />,
    ),
  );
  await act(async () => composer.current!.addDroppedFiles([file]));

  // Another chat is opened, then this one again, and typing goes on there.
  await act(async () => root.unmount());
  root = createRoot(host);
  store.setPrompt(target, "look at this and fix the header");
  await act(async () => ready.resolve({ ok: true, file, recompressed: false }));

  pictures.prepare = null;
  pictures.read = null;
  objectUrl.mockRestore();
  expect(draftOf(target)?.images.map((image) => image.name)).toEqual(["shot.png"]);
  expect(draftOf(target)?.prompt).toContain("look at this and fix the header");
  expect(draftOf(target)?.prompt).toContain("t3-context://");
  // Saved too: nobody may open this chat again before the app closes.
  expect(draftOf(target)?.persistedAttachments.map((image) => image.name)).toEqual(["shot.png"]);
});

it("links a big pasted file in the chat it was pasted in, not the one opened since", async () => {
  const first = threadProps(ThreadId.make("paste-from"));
  const second = threadProps(ThreadId.make("paste-other"));
  const copied = deferred<ReadonlyArray<object>>();
  vi.stubGlobal("desktopBridge", {
    readClipboardFiles: () => copied.promise,
    getPathForFile: () => "",
  });
  const store = useComposerDraftStore.getState();
  store.setPrompt(first.composerDraftTarget, "summarize");
  store.setPrompt(second.composerDraftTarget, "unrelated");
  const promptRef = { current: "summarize" };
  const show = (chat: ReturnType<typeof threadProps>) =>
    act(async () => root.render(<ChatComposer {...props} {...chat} promptRef={promptRef} />));
  await show(first);
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.assign(paste, {
    clipboardData: { files: [new File(["x"], "film.mov")], types: ["Files"], getData: () => "" },
  });
  await act(async () => {
    host.querySelector('[role="textbox"][aria-label="Message"]')!.dispatchEvent(paste);
  });
  promptRef.current = "unrelated";
  await show(second);
  await act(async () =>
    copied.resolve([{ name: "film.mov", path: "/Users/me/film.mov", data: null }]),
  );
  expect(draftOf(second.composerDraftTarget)?.prompt).toBe("unrelated");
  expect(draftOf(first.composerDraftTarget)?.prompt).toBe(
    "summarize [film.mov](/Users/me/film.mov) ",
  );
});

it("says so when a folder or a big file cannot go into an open question", async () => {
  const chat = threadProps(ThreadId.make("question-drop"));
  vi.stubGlobal("desktopBridge", { getPathForFile: (file: File) => `/Users/me/${file.name}` });
  const toast = vi.spyOn(toastManager, "add");
  const composer = createRef<ChatComposerHandle>();
  await act(async () =>
    root.render(
      <QuestionComposer
        {...chat}
        supportsQuestionAttachments
        maxFileAttachmentBytes={1024}
        composerRef={composer}
      />,
    ),
  );
  await act(async () => composer.current!.addDroppedFolders([new File([], "photos")]));
  const film = new File(["x"], "film.mov");
  Object.defineProperty(film, "size", { value: 60 * 1024 * 1024 });
  await act(async () => composer.current!.addDroppedFiles([film]));
  expect(toast.mock.calls.map(([shown]) => shown.title)).toEqual([
    "Could not add to chat",
    "Could not add to chat",
  ]);
  toast.mockRestore();
});

it("brings a pasted file into the chat it was pasted in after another chat was opened", async () => {
  const first = threadProps(ThreadId.make("chip-from"));
  const second = threadProps(ThreadId.make("chip-other"));
  const bytes = deferred<Response>();
  // Others may fetch something meanwhile; a response's bytes can be read once only.
  download.fetch.mockImplementation(async () => (await bytes.promise).clone());
  const createUrl = vi
    .spyOn(assetEnvironment, "createUrl")
    .mockReturnValue(Atom.make(AsyncResult.success({ relativeUrl: "/plan.txt" })) as never);
  const store = useComposerDraftStore.getState();
  store.setPrompt(first.composerDraftTarget, "read");
  store.setPrompt(second.composerDraftTarget, "unrelated");
  const promptRef = { current: "read" };
  const composer = createRef<ChatComposerHandle>();
  const show = (chat: ReturnType<typeof threadProps>) =>
    act(async () =>
      root.render(
        <RouterContextProvider router={emptyRouter()}>
          <ChatComposer
            {...props}
            {...chat}
            promptRef={promptRef}
            composerRef={composer}
            maxFileAttachmentBytes={1024}
          />
        </RouterContextProvider>,
      ),
    );
  await show(first);
  const contextId = toKindScopedComposerContextId("file", "plan");
  const text = `[plan.txt](t3-context://v1/file/${contextId})`;
  const fragment = encodeComposerContextFragment({
    version: 1,
    source: { environmentId: EnvironmentId.make("other") },
    records: [
      {
        version: 1,
        kind: "file",
        contextId,
        label: "plan.txt",
        attachmentId: "plan-upload",
        name: "plan.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
      },
    ],
  } as never);
  const clipboardData = {
    getData: (type: string) =>
      type === "text/plain" ? text : type === COMPOSER_CONTEXT_CLIPBOARD_MIME ? fragment : "",
  } as DataTransfer;
  await act(async () => {
    composer.current!.insertTextAtEnd(text, { ensureLeadingBoundary: true, clipboardData });
  });
  promptRef.current = "unrelated";
  await show(second);
  await act(async () => bytes.resolve(new Response("plan")));
  await vi.waitFor(() => expect(draftOf(first.composerDraftTarget)?.files).toHaveLength(1), 10_000);
  createUrl.mockRestore();

  const pasted = draftOf(first.composerDraftTarget)!;
  expect(pasted.files.map((file) => file.name)).toEqual(["plan.txt"]);
  expect(pasted.prompt.trim()).toBe(
    `read ${formatInlineContextReference(fileContextReference(pasted.files[0]!))}`,
  );
  expect(draftOf(second.composerDraftTarget)).toMatchObject({ prompt: "unrelated", files: [] });
});

it("attaches a dropped chat to the message it was dropped on after another chat was opened", async () => {
  const first = threadProps(ThreadId.make("drop-from"));
  const second = threadProps(ThreadId.make("drop-other"));
  const read = deferred<never>();
  const transcript = vi
    .spyOn(orchestrationEnvironment.threadTranscript, "run")
    .mockReturnValue(read.promise);
  const store = useComposerDraftStore.getState();
  store.setPrompt(first.composerDraftTarget, "compare");
  store.setPrompt(second.composerDraftTarget, "unrelated");
  const promptRef = { current: "compare" };
  const show = (chat: ReturnType<typeof threadProps>) =>
    act(async () =>
      root.render(
        <RouterContextProvider router={emptyRouter()}>
          <ChatComposer
            {...props}
            {...chat}
            promptRef={promptRef}
            maxFileAttachmentBytes={100_000}
          />
        </RouterContextProvider>,
      ),
    );
  await show(first);
  await act(async () => {
    host.querySelector("form")!.dispatchEvent(
      new CustomEvent(THREAD_CONTEXT_DROP_EVENT, {
        detail: [{ environmentId: EnvironmentId.make("far"), threadId: ThreadId.make("far-away") }],
      }),
    );
  });
  promptRef.current = "unrelated";
  await show(second);
  await act(async () =>
    read.resolve(
      AsyncResult.success({
        threadId: ThreadId.make("far-away"),
        title: "Far away",
        updatedAt: DateTime.makeUnsafe("2026-12-24T00:00:00.000Z"),
        items: [],
      }) as never,
    ),
  );
  transcript.mockRestore();

  const dropped = draftOf(first.composerDraftTarget)!;
  expect(dropped.files.map((file) => file.name)).toEqual([expect.stringMatching(/^Far away/)]);
  expect(dropped.prompt).toMatch(/^compare \[Far away/);
  expect(draftOf(second.composerDraftTarget)).toMatchObject({ prompt: "unrelated", files: [] });
});

it("saves a picture for a restart when another chat is opened right after adding it", async () => {
  const chat = threadProps(ThreadId.make("quick-switch"));
  const read = deferred<string>();
  pictures.read = () => read.promise;
  const file = new File(["png"], "shot.png", { type: "image/png" });
  useComposerDraftStore.getState().addImage(chat.composerDraftTarget, {
    type: "image",
    id: "quick",
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: "blob:quick",
    file,
  });
  await act(async () => root.render(<ChatComposer {...props} {...chat} />));
  await act(async () =>
    root.render(<ChatComposer {...props} {...threadProps(ThreadId.make("quick-other"))} />),
  );
  await act(async () => read.resolve("data:image/png;base64,cG5n"));
  pictures.read = null;
  expect(draftOf(chat.composerDraftTarget)?.persistedAttachments.map((image) => image.id)).toEqual([
    "quick",
  ]);
});

it("does not undo back to the answer of another chat's question", async () => {
  const first = threadProps(ThreadId.make("undo-first"));
  const second = threadProps(ThreadId.make("undo-second"));
  const editor = () =>
    host.querySelector<HTMLElement & { editor: Editor }>('[role="textbox"][aria-label="Message"]')!
      .editor;
  // A chat window shows one chat after another in the same composer.
  const show = (chat: ReturnType<typeof threadProps>) =>
    act(async () => root.render(<QuestionComposer {...chat} />));
  await show(first);
  await act(async () => void editor().commands.insertContent("only for the first"));
  await show(second);
  await act(async () => void editor().commands.insertContent("mine"));
  await act(async () => void editor().commands.undo());
  await act(async () => void editor().commands.undo());
  expect(editorText()).toBe("");
  expect(draftOf(second.composerDraftTarget)?.prompt ?? "").toBe("");
  await show(first);
  expect(editorText()).toBe("only for the first");
});

it("keeps a code comment left on a diff while a question was being answered", async () => {
  const chat = threadProps(ThreadId.make("question-comment"));
  const store = useComposerDraftStore.getState();
  const router = emptyRouter();
  const requestId = `ask-${chat.activeThreadId}`;
  const show = (composer: ReactNode) =>
    act(async () =>
      root.render(<RouterContextProvider router={router}>{composer}</RouterContextProvider>),
    );
  await show(<QuestionComposer {...chat} />);
  // The diff panel adds it to the chat; the box shows the answer, so its chip is not in view.
  await act(async () => store.addReviewComment(chat.composerDraftTarget, codeComment));
  await act(async () =>
    setPendingUserInputComposerAnswer(
      chat.composerDraftTarget,
      requestId,
      { id: "how", multiSelect: false },
      "slowly",
    ),
  );
  expect(editorText()).toBe("slowly");

  // Answered: the box is the chat's again. A comment without a chip would go with the next key.
  await act(async () => store.setPrompt(chat.composerDraftTarget, ""));
  await show(<ChatComposer {...props} {...chat} />);
  expect(draftOf(chat.composerDraftTarget)).toMatchObject({
    prompt: `${formatInlineContextReference(reviewCommentContextReference(codeComment))} `,
    reviewComments: [codeComment],
  });
});

it("types on after the text that comes back once a question is answered, not into its middle", async () => {
  const chat = threadProps(ThreadId.make("question-caret"));
  const editor = () =>
    host.querySelector<HTMLElement & { editor: Editor }>('[role="textbox"][aria-label="Message"]')!
      .editor;
  const endWith = (prompt: string) =>
    act(async () => {
      useComposerDraftStore.getState().setPrompt(chat.composerDraftTarget, prompt);
      root.render(<QuestionComposer {...chat} answered />);
    });
  await act(async () => root.render(<QuestionComposer {...chat} />));
  await act(async () => editor().view.dom.focus());
  await act(async () => void editor().commands.insertContent("only today"));
  await endWith("also look at the memory use");
  await act(async () => void editor().commands.insertContent(", please"));
  expect(editorText()).toBe("also look at the memory use, please");

  // An answer the draft kept was not sent: the caret stays where the user was typing.
  await act(async () => root.render(<QuestionComposer {...chat} />));
  await act(async () => void editor().commands.setContent("only today"));
  await act(async () => void editor().commands.setTextSelection(5));
  await endWith("only today\n\nalso the disk");
  await act(async () => void editor().commands.insertContent("for "));
  expect(draftOf(chat.composerDraftTarget)?.prompt).toBe("onlyfor  today\n\nalso the disk");
});
