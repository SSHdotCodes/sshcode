// @vitest-environment jsdom
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type ServerProvider,
  type WorkflowDefinition,
} from "@t3tools/contracts";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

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
  composerTargetKey,
} from "../../composerDraftStore";
import { cancelPreparingComposerImages } from "./preparingComposerImages";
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
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { setUiModePreference } from "../../hooks/useTheme";
import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";
import { toastManager } from "../ui/toast";
import { THREAD_CONTEXT_DROP_EVENT } from "./threadContextDrag";
import { pendingDraftWork } from "./pendingDraftWork";
import { makeUnsentAttachments } from "../../unsentAttachments";
import { commonRuntimeModeNotice, runtimeModeConfig } from "./runtimeModeConfig";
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
  onRepeatMessage: noop,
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

it("distinguishes a draft that can wait for a connection from one that cannot send", async () => {
  useComposerDraftStore.getState().setPrompt(draftId, "Keep these words");
  const render = (phase: "error" | "reconnecting", isConnecting = false) =>
    act(async () =>
      root.render(
        <ChatComposer
          {...props}
          providerStatuses={[readyProvider]}
          isConnecting={isConnecting}
          environmentUnavailable={{
            label: "Desk",
            connection: { phase, error: null, traceId: null },
          }}
        />,
      ),
    );
  const send = () => host.querySelector<HTMLButtonElement>('[data-composer-primary-mode="send"]')!;
  await render("error");
  expect(send().disabled).toBe(true);
  expect(send().ariaLabel).toContain("Desk");
  await render("reconnecting");
  expect(send().disabled).toBe(false);
  await render("reconnecting", true);
  expect(send().disabled).toBe(true);
  expect(send().ariaLabel).toBe("Waiting to send");
  expect(host.querySelector('[role="textbox"][aria-label="Message"]')?.textContent).toBe(
    "Keep these words",
  );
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

it("does not point provider settings at a removed instance or claim no provider is enabled", async () => {
  const openSetup = vi.fn();
  useComposerDraftStore.getState().setPrompt(props.composerDraftTarget, "");
  const removedInstanceId = ProviderInstanceId.make("removed_provider_legacy");
  const claudeDisabled: ServerProvider = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: false,
    installed: true,
    version: null,
    status: "disabled",
    auth: { status: "unknown" },
    checkedAt: "2026-12-26T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  const codexReady: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-26T00:00:00.000Z",
    models: [{ slug: "gpt-5.5", name: "GPT 5.5", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
  await act(async () =>
    root.render(
      <ChatComposer
        {...props}
        lockedProvider={ProviderDriverKind.make("claudeAgent")}
        activeThreadModelSelection={{ instanceId: removedInstanceId, model: "claude-3-5-sonnet" }}
        providerStatuses={[claudeDisabled, codexReady]}
        settings={{
          ...props.settings,
          providerInstances: {
            [claudeDisabled.instanceId]: {
              driver: claudeDisabled.driver,
              enabled: false,
              config: {},
            },
            [codexReady.instanceId]: { driver: codexReady.driver, enabled: true, config: {} },
          },
        }}
        onOpenProviderSetup={openSetup}
      />,
    ),
  );
  const setupBtn = host.querySelector<HTMLButtonElement>('[data-chat-provider-unavailable="true"]');
  expect(setupBtn).not.toBeNull();
  await act(async () => setupBtn?.click());
  // Must open the matching configured driver (claudeAgent), never the removed instance id.
  expect(openSetup).toHaveBeenCalledWith("claudeAgent");
  expect(host.textContent).not.toContain("Turn on a provider in Settings to send a message");
  expect(host.textContent).toContain("provider was removed");
});

it("stops the agent from the folded box of a narrow window", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: /max-width/.test(query),
    addEventListener() {},
    removeEventListener() {},
  }));
  const onInterrupt = vi.fn();
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await act(async () =>
    root.render(
      <RouterContextProvider router={router}>
        <ChatComposer
          {...props}
          phase="running"
          canInterrupt
          runtimeActiveRunId={"run" as never}
          onInterrupt={onInterrupt}
        />
      </RouterContextProvider>,
    ),
  );
  // The open box stays on the page, hidden.
  const button = (label: string) =>
    host.querySelector<HTMLButtonElement>(
      `[data-chat-composer-mobile-collapsed="true"] > :first-child button[aria-label="${label}"]`,
    );
  expect(button("Submit message")).toBeNull();
  await act(async () => button("Stop generation")!.click());
  expect(onInterrupt).toHaveBeenCalledOnce();
  expect(button("Stopping")?.disabled).toBe(true);
});

it("does not name the chat in the Discord look's message box while names are hidden", async () => {
  setUiModePreference("discord");
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
  try {
    const chat = {
      ...props,
      activeThreadId: ThreadId.make("payroll"),
      threadTitle: "Payroll",
      // Which providers there are is still to come, so that is not what the box asks for.
      providerCatalogKnown: false,
    };
    await act(async () => root.render(<ChatComposer {...chat} />));
    expect(host.innerHTML).not.toContain("Payroll");
    expect(host.innerHTML).toMatch(/Message #Chat /);
  } finally {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    setUiModePreference("default");
  }
});

it("reveals controls that Tab leaves partly under Add or Send on a narrow composer", async () => {
  await act(async () => root.render(<ChatComposer {...props} />));
  const strip = host.querySelector<HTMLElement>("[data-chat-composer-footer-controls]")!;
  // jsdom has no layout. Reproduce the visible strip and its two clipped controls.
  const model = strip.appendChild(document.createElement("button"));
  const mode = strip.appendChild(document.createElement("button"));
  // Programmatic focus in jsdom does not simulate the keyboard modality.
  for (const button of [model, mode]) {
    const matches = button.matches.bind(button);
    vi.spyOn(button, "matches").mockImplementation(
      (selector) => selector === ":focus-visible" || matches(selector),
    );
  }
  Object.defineProperties(strip, {
    clientWidth: { value: 266 },
    scrollWidth: { value: 420 },
  });
  strip.getBoundingClientRect = () => new DOMRect(441, 0, 266, 50);
  model.getBoundingClientRect = () => new DOMRect(449 - strip.scrollLeft, 0, 224, 50);
  strip.scrollLeft = 154;
  await act(async () => model.focus());
  expect(document.activeElement === model).toBe(true);
  expect(model.getBoundingClientRect().left).toBeGreaterThanOrEqual(441);
  await act(async () => model.blur());
  strip.scrollLeft = 0;
  mode.getBoundingClientRect = () => new DOMRect(681 - strip.scrollLeft, 0, 98, 50);
  await act(async () => mode.focus());
  expect(mode.getBoundingClientRect().right).toBeLessThanOrEqual(707);
});

it("only groups the sandbox warning when every mode gives the same warning", () => {
  expect(commonRuntimeModeNotice("claudeAgent")).toBe("SSHCode adds no OS sandbox.");
  for (const driver of ["codex", "cursor", "muse"]) {
    expect(commonRuntimeModeNotice(driver)).toBeNull();
  }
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

it("only measures a desktop draft's line breaks when scrolling can collapse it", async () => {
  vi.useFakeTimers();
  const thread = threadProps(ThreadId.make("wrapping"));
  const router = emptyRouter();
  const render = (composerCollapseOnScroll: boolean) =>
    act(async () =>
      root.render(
        <RouterContextProvider router={router}>
          <ChatComposer
            {...props}
            {...thread}
            settings={{ ...props.settings, composerCollapseOnScroll }}
            timelineOverflows
          />
        </RouterContextProvider>,
      ),
    );
  await render(false);
  const editor = host.querySelector<HTMLElement>('[data-testid="composer-editor"]')!;
  Object.defineProperty(editor, "clientWidth", { value: 500 });
  using measure = vi.spyOn(Range.prototype, "selectNodeContents");
  const type = async (text: string) => {
    measure.mockClear();
    await act(async () =>
      useComposerDraftStore.getState().setPrompt(thread.composerDraftTarget, text),
    );
    await act(async () => vi.advanceTimersByTimeAsync(32));
    expect(editor.textContent).toBe(text);
  };
  await type("a");
  expect(measure).not.toHaveBeenCalledWith(editor);
  await render(true);
  await type("ab");
  expect(measure).toHaveBeenCalledWith(editor);
  await render(false);
  await type("abc");
  expect(measure).not.toHaveBeenCalledWith(editor);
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
  const render = (offline: boolean | "expired") =>
    act(async () =>
      root.render(
        <ChatComposer
          {...props}
          canScheduleMessage
          providerStatuses={[provider]}
          environmentUnavailable={
            offline
              ? {
                  label: "Workshop",
                  connection: {
                    phase: offline === "expired" ? "error" : "reconnecting",
                    error: null,
                    traceId: null,
                  },
                }
              : null
          }
          scheduleUnavailableReason={offline === "expired" ? "Sign in again in Connections." : null}
          onSend={onSend}
          onScheduleMessage={onScheduleMessage}
        />,
      ),
    );
  await render(false);
  const find = (selector: string, text: string) =>
    [...document.querySelectorAll<HTMLElement>(selector)].find((element) =>
      element.textContent?.includes(text),
    )!;
  await act(async () => host.querySelector<HTMLElement>('[aria-label="Add menu"]')!.click());
  await act(async () => find('[role="menuitem"]', "Schedule message").click());
  await render(true);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    "Reconnect Workshop before scheduling this message.",
  );
  expect(find('button[type="submit"]', "Schedule message")).toHaveProperty("disabled", true);
  await render("expired");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    "Sign in again in Connections.",
  );
  await render(false);
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Reconnect");
  // A clipboard read can still turn this text-only draft into a message with attachments.
  pendingDraftWork.begin(draftId);
  try {
    await act(async () => find('button[type="submit"]', "Schedule message").click());
    expect(onScheduleMessage).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/attachment/i);
  } finally {
    pendingDraftWork.end(draftId);
  }
  await act(async () => find('button[type="submit"]', "Schedule message").click());
  expect(onScheduleMessage).toHaveBeenCalledOnce();
  // The dialog is a portal, so its form submit bubbles to the composer's form in React.
  expect(onSend).not.toHaveBeenCalled();
  useComposerDraftStore.getState().setPrompt(draftId, "");
});

const readyProvider = {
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

it("keeps live dictation in the draft when Send is clicked before the last words", async () => {
  const promptRef = { current: "compare both" };
  const sent: string[] = [];
  const send = () => {
    sent.push(promptRef.current);
  };
  useComposerDraftStore.getState().setPrompt(draftId, promptRef.current);
  await act(async () =>
    root.render(
      <ChatComposer
        {...props}
        providerStatuses={[readyProvider]}
        onSend={send}
        promptRef={promptRef}
      />,
    ),
  );
  const editor = host.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!.editor;
  const submit = () =>
    act(async () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  const notice = vi.spyOn(toastManager, "add").mockReturnValue("notice");
  try {
    await act(async () => {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    await submit();
    expect(sent).toEqual([]);
    expect(notice).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringMatching(/dictating/i) }),
    );
    await act(async () => {
      editor.commands.insertContentAt("compare both".length + 1, " versions");
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    await submit();
    expect(sent).toEqual(["compare both versions"]);
  } finally {
    notice.mockRestore();
    useComposerDraftStore.getState().setPrompt(draftId, "");
  }
});

it.each(["missing", "signed out", "managed missing", "managed signed out"])(
  "keeps the first message when the selected agent is %s",
  async (problem) => {
    const missingCodex: ServerProvider = {
      ...readyProvider,
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      installed: false,
      auth: { status: "unknown" },
      status: "error",
      models: [],
    };
    const promptRef = { current: "Plant the seeds" };
    const sent: string[] = [];
    const render = (provider: ServerProvider, model: string, others: ServerProvider[] = []) =>
      act(async () =>
        root.render(
          <ChatComposer
            {...props}
            isServerThread
            hasThreadShell
            activeThreadModelSelection={{ instanceId: provider.instanceId, model }}
            providerStatuses={[provider, ...others]}
            onSend={() => {
              sent.push(promptRef.current);
            }}
            promptRef={promptRef}
          />,
        ),
      );
    const submit = () =>
      act(async () => {
        host
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
    const notice = vi.spyOn(toastManager, "add").mockReturnValue("notice");
    useComposerDraftStore.getState().setPrompt(draftId, promptRef.current);
    try {
      if (problem === "missing") {
        await render(missingCodex, "gpt-6-astra", [readyProvider]);
      } else if (problem === "managed missing") {
        // Managed Codex reports status "warning" with auth "unauthenticated" when not installed.
        await render(
          {
            ...missingCodex,
            status: "warning",
            auth: { status: "unauthenticated" },
          },
          "gpt-6-astra",
          [readyProvider],
        );
      } else if (problem === "managed signed out") {
        await render(
          {
            ...missingCodex,
            installed: true,
            status: "warning",
            auth: { status: "unauthenticated" },
          },
          "gpt-6-astra",
          [readyProvider],
        );
      } else {
        await render(
          { ...readyProvider, status: "error", auth: { status: "unauthenticated" } },
          "opus",
        );
      }
      await submit();
      expect(sent).toEqual([]);
      expect(notice).toHaveBeenCalledWith(
        expect.objectContaining({
          description: expect.stringMatching(
            problem === "missing" || problem === "managed missing"
              ? /choose another model.*Codex/i
              : problem === "managed signed out"
                ? /sign in to Codex/i
                : /sign in to Claude Code/i,
          ),
        }),
      );
      await render(readyProvider, "opus", [missingCodex]);
      await submit();
      expect(sent).toEqual(["Plant the seeds"]);
    } finally {
      notice.mockRestore();
      useComposerDraftStore.getState().setPrompt(draftId, "");
    }
  },
);

it("does not block the first message while Codex has not been checked yet", async () => {
  const uncheckedCodex: ServerProvider = {
    ...readyProvider,
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    installed: false,
    auth: { status: "unknown" },
    status: "warning",
    models: [],
  };
  const promptRef = { current: "Plant the seeds" };
  const sent: string[] = [];
  useComposerDraftStore.getState().setPrompt(draftId, promptRef.current);
  try {
    await act(async () =>
      root.render(
        <ChatComposer
          {...props}
          isServerThread
          hasThreadShell
          activeThreadModelSelection={{
            instanceId: uncheckedCodex.instanceId,
            model: "gpt-6-astra",
          }}
          providerStatuses={[uncheckedCodex]}
          onSend={() => {
            sent.push(promptRef.current);
          }}
          promptRef={promptRef}
        />,
      ),
    );
    await act(async () => {
      host
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(sent).toEqual(["Plant the seeds"]);
  } finally {
    useComposerDraftStore.getState().setPrompt(draftId, "");
  }
});

it("says why Enter did not send while agents are still loading right after a start", async () => {
  const promptRef = { current: "hello right after start" };
  const onSend = vi.fn();
  useComposerDraftStore.getState().setPrompt(draftId, promptRef.current);
  await act(async () =>
    root.render(
      <ChatComposer
        {...props}
        providerStatuses={[]}
        providerCatalogKnown={false}
        onSend={onSend}
        promptRef={promptRef}
      />,
    ),
  );
  const form = host.querySelector("form")!;
  const notice = vi.spyOn(toastManager, "add").mockReturnValue("notice");
  try {
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "composer-send-disabled",
        title: "Message still in the composer",
        description: "Loading agents",
      }),
    );
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe(
      "hello right after start",
    );
  } finally {
    notice.mockRestore();
    useComposerDraftStore.getState().setPrompt(draftId, "");
  }
});

it("passes a message on while the computer has yet to say what this window may do", async () => {
  useComposerDraftStore.getState().setPrompt(draftId, "Written before the server is up");
  const send = vi.fn();
  const render = () =>
    act(async () =>
      root.render(
        <ChatComposer
          {...props}
          providerStatuses={[readyProvider]}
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

it("hides the draft picture on screen while keeping the original name for its preview", async () => {
  const threadId = ThreadId.make("draft-picture");
  const target = { environmentId, threadId };
  const file = new File(["marble"], "marble.png", { type: "image/png" });
  useComposerDraftStore.getState().addImage(target, {
    type: "image",
    id: "picture",
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: "blob:draft",
    file,
    source: {
      kind: "snap-shot",
      appName: "Browser",
      windowTitle: "Marble payroll",
      capturedAt: "2026-08-27T00:00:00.000Z",
    },
  });
  const onExpandImage = vi.fn();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
  try {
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
          onExpandImage={onExpandImage}
        />,
      ),
    );
    const visible = [
      host.textContent,
      ...Array.from(
        host.querySelectorAll<HTMLElement>("[alt],[aria-label],[title]"),
        (el) => el.getAttribute("aria-label") ?? el.getAttribute("alt") ?? el.title,
      ),
    ].join(" ");
    expect(visible).not.toContain("Marble payroll");
    expect(visible).not.toContain(file.name);
    const button = host.querySelector<HTMLElement>('[aria-label^="Preview File "]')!;
    await act(async () => button.click());
    expect(onExpandImage.mock.calls[0]![0].images[0].name).toBe(file.name);
    expect(draftOf(target)?.images[0]?.name).toBe(file.name);
  } finally {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    await act(async () => {
      useComposerDraftStore.getState().removeImage(target, "picture");
    });
  }
});

it("leaves the keyboard in the message box when a click opens a picture in it", async () => {
  const threadId = ThreadId.make("look-at-picture");
  const target = { environmentId, threadId };
  const file = new File(["garden"], "garden.png", { type: "image/png" });
  useComposerDraftStore.getState().addImage(target, {
    type: "image",
    id: "garden",
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl: "blob:garden",
    file,
  });
  // The preview gives focus back to what has it as it opens.
  const focused: Array<string | null> = [];
  const onExpandImage = () =>
    void focused.push(
      document.activeElement?.getAttribute("aria-label") ?? document.activeElement!.tagName,
    );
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
        onExpandImage={onExpandImage}
      />,
    ),
  );
  const picture = host.querySelector<HTMLElement>('[aria-label="Preview garden.png"]')!;
  const press = (detail: number) =>
    act(async () => {
      picture.focus();
      picture.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
    });
  await press(1);
  // Enter on the picture reports no click count, and leads back to the picture.
  await press(0);
  expect(focused).toEqual(["Message", "Preview garden.png"]);
  useComposerDraftStore.getState().removeImage(target, "garden");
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

it("closes an empty stash when the same composer switches to another empty chat", async () => {
  usePromptStashStore.setState({ entries: [] });
  const router = emptyRouter();
  const show = (id: string) =>
    act(async () =>
      root.render(
        <RouterContextProvider router={router}>
          <ChatComposer
            {...props}
            {...threadProps(ThreadId.make(id))}
            promptRef={{ current: "" }}
            keybindings={stashKeybindings}
          />
        </RouterContextProvider>,
      ),
    );
  await show("stash-one");
  await pressStash();
  expect(document.body.textContent).toContain("Nothing stashed yet.");
  await show("stash-two");
  expect(document.body.textContent).not.toContain("Nothing stashed yet.");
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
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
  try {
    await show(second);
    await pressStash();
    expect(editorText()).toMatch(/compare with Chat \w+ first/);
    expect(host.querySelector('[aria-label*="Older chat"]')).toBeNull();
  } finally {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  }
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

it.each([
  "read @./src/a.ts  ",
  "use $review\n",
  "use $review now  ",
  "    if ready:\n        return result\n",
])("brings %j back from the stash verbatim, its last chip included", async (typed) => {
  const chat = threadProps(ThreadId.make("stash-chip-" + typed.length));
  useComposerDraftStore.getState().setPrompt(chat.composerDraftTarget, typed);
  await act(async () =>
    root.render(
      <RouterContextProvider router={emptyRouter()}>
        <ChatComposer
          {...props}
          {...chat}
          keybindings={stashKeybindings}
          promptRef={{ current: typed }}
        />
      </RouterContextProvider>,
    ),
  );
  await pressStash();
  expect(draftOf(chat.composerDraftTarget)).toBeNull();
  await pressStash();
  expect(draftOf(chat.composerDraftTarget)?.prompt).toBe(typed);
});

it.each(["queue", "steer"] as const)(
  "honors the alternate to %s while the agent starts",
  async (followUpBehavior) => {
    const chat = threadProps(ThreadId.make("starting-" + followUpBehavior));
    const send = vi.fn();
    useComposerDraftStore.getState().setPrompt(chat.composerDraftTarget, "follow-up");
    await act(async () =>
      root.render(
        <RouterContextProvider router={emptyRouter()}>
          <ChatComposer
            {...props}
            {...chat}
            providerStatuses={[readyProvider]}
            phase="connecting"
            followUpRunning
            canSteer
            canInterrupt
            settings={{ ...props.settings, followUpBehavior }}
            keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
            promptRef={{ current: "follow-up" }}
            onSend={send}
          />
        </RouterContextProvider>,
      ),
    );
    await act(async () => {
      host.querySelector('[contenteditable="true"]')!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(send.mock.calls.map((call) => call[1])).toEqual([
      followUpBehavior === "queue" ? "steer" : "queue",
    ]);
  },
);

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

it("leaves the prompt alone when the save key is pressed while typing in an open file or a web page", async () => {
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
  // A page in the browser panel has its own fields, which the app cannot see.
  const page = document.body.appendChild(document.createElement("webview"));
  await pressStash(page);
  expect(draftOf(chat.composerDraftTarget)?.prompt).toBe("half a message");

  page.remove();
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

async function chooseFile(input: HTMLInputElement, name: string) {
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["x"], name)] });
  await act(async () => void input.dispatchEvent(new Event("change", { bubbles: true })));
}

it("attaches a file to a narrow question even if the editor folds while picking", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: /max-width/.test(query),
    addEventListener() {},
    removeEventListener() {},
  }));
  const chat = threadProps(ThreadId.make("narrow-answer"));
  const render = (expanded: boolean) =>
    act(async () =>
      root.render(
        <QuestionComposer
          {...chat}
          forceExpandedOnMobile={expanded}
          supportsQuestionAttachments
          maxFileAttachmentBytes={1024 * 1024}
        />,
      ),
    );
  await render(true);
  const picked: HTMLInputElement[] = [];
  host.querySelector<HTMLInputElement>('input[type="file"]')!.addEventListener("click", (event) => {
    picked.push(event.currentTarget as HTMLInputElement);
  });
  await act(async () => host.querySelector<HTMLElement>('[aria-label="Attach files"]')?.click());
  expect(picked).toHaveLength(1);
  await render(false);
  await chooseFile(picked[0]!, "delivery.csv");
  await render(true);
  expect(host.textContent).toContain("delivery.csv");
  expect(draftOf(chat.composerDraftTarget)?.files ?? []).toHaveLength(0);
});

it("keeps a late file choice out of the draft after another window answers the question", async () => {
  const chat = threadProps(ThreadId.make("late-question-file"));
  const render = (answered: boolean) =>
    act(async () =>
      root.render(
        <QuestionComposer
          {...chat}
          supportsQuestionAttachments
          maxFileAttachmentBytes={1024 * 1024}
          answered={answered}
        />,
      ),
    );
  const picker = () => host.querySelector<HTMLInputElement>('input[type="file"]')!;
  await render(false);
  const answerPicker = picker();
  await render(true);
  await chooseFile(answerPicker, "for-the-question.csv");
  expect(draftOf(chat.composerDraftTarget)?.files ?? []).toHaveLength(0);
  await chooseFile(picker(), "for-the-chat.csv");
  expect(draftOf(chat.composerDraftTarget)?.files.map((file) => file.name)).toEqual([
    "for-the-chat.csv",
  ]);
});

it("identifies the question from both a focused option and the custom answer field", async () => {
  const chat = threadProps(ThreadId.make("question-context"));
  await act(async () => root.render(<QuestionComposer {...chat} />));
  const option = host.querySelector<HTMLButtonElement>("[data-question-option]")!;
  act(() => option.focus());
  const group = document.activeElement?.closest('[role="group"]');
  const question = document.getElementById(group?.getAttribute("aria-labelledby") ?? "");
  expect(question?.textContent).toContain("How should I do it?");
  const editor = host.querySelector<HTMLElement>('[role="textbox"][aria-label="Message"]')!;
  act(() => editor.focus());
  expect(document.activeElement?.getAttribute("aria-describedby")).toBe(question?.id);
  await act(async () => root.render(<QuestionComposer {...chat} answered />));
  expect(
    host.querySelector('[role="textbox"][aria-label="Message"]')?.hasAttribute("aria-describedby"),
  ).toBe(false);
});

it("identifies the exact command from the approval choices when the provider asks again", async () => {
  const chat = threadProps(ThreadId.make("approval-context"));
  for (const detail of ["cat package.json", "cat packages/app/package.json"]) {
    const approval = {
      requestId: RuntimeRequestId.make(detail),
      requestKind: "command" as const,
      createdAt: "2026-12-01T00:00:00Z",
      responseCapability: "live" as const,
      detail,
    };
    await act(async () =>
      root.render(
        <ChatComposer
          {...props}
          {...chat}
          pendingRequestsHydrated
          pendingApprovals={[approval]}
          activePendingApproval={approval}
        />,
      ),
    );
    const approve = host.querySelector<HTMLButtonElement>('[data-approval-decision="accept"]')!;
    act(() => approve.focus());
    const group = document.activeElement?.closest('[role="group"]');
    expect(document.getElementById(group?.getAttribute("aria-labelledby") ?? "")?.textContent).toBe(
      detail,
    );
  }
});

it("waits for a stashed prompt's pictures before it brings the prompt back", async () => {
  const chat = threadProps(ThreadId.make("stash-saving"));
  const picture = "data:image/png;base64,iVBORw0KGgo=";
  usePromptStashStore.getState().stashEntry({
    id: "saving",
    createdAt: "2026-12-26T12:00:00.000Z",
    prompt: "look at this",
    attachments: [],
    droppedImageNames: [],
    unreadableImageNames: [],
    pendingImageCount: 1,
  });
  await act(async () =>
    root.render(
      <RouterContextProvider router={emptyRouter()}>
        <ChatComposer
          {...props}
          {...chat}
          keybindings={stashKeybindings}
          promptRef={{ current: "" }}
        />
      </RouterContextProvider>,
    ),
  );
  await pressStash();
  await act(async () =>
    document.querySelector<HTMLElement>('[data-stash-restore="saving"]')!.click(),
  );
  await act(async () => {
    usePromptStashStore.getState().finalizeEntryImages("saving", {
      attachments: [
        { id: "shot", name: "shot.png", mimeType: "image/png", sizeBytes: 8, dataUrl: picture },
      ],
      droppedImageNames: [],
      unreadableImageNames: [],
    });
  });

  const draft = draftOf(chat.composerDraftTarget);
  expect(draft?.prompt).toBe("look at this");
  expect(draft?.images.map((image) => image.name)).toEqual(["shot.png"]);
  expect(usePromptStashStore.getState().entries).toEqual([]);
});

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

it("does not restore a stashed prompt whose pictures are still saving while a question is open", async () => {
  const chat = threadProps(ThreadId.make("stash-question-pending-image"));
  usePromptStashStore.getState().stashEntry({
    id: "saving-for-question",
    createdAt: "2026-12-26T12:00:00.000Z",
    prompt: "with a screenshot",
    attachments: [],
    droppedImageNames: [],
    unreadableImageNames: [],
    pendingImageCount: 1,
  });
  useComposerDraftStore.getState().setPrompt(chat.composerDraftTarget, "");
  await act(async () => root.render(<QuestionComposer {...chat} keybindings={stashKeybindings} />));

  await pressStash();
  await act(async () =>
    document.querySelector<HTMLElement>('[data-stash-restore="saving-for-question"]')!.click(),
  );
  await act(async () => {
    usePromptStashStore.getState().finalizeEntryImages("saving-for-question", {
      attachments: [
        {
          id: "shot",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 8,
          dataUrl: "data:image/png;base64,iVBORw0KGgo=",
        },
      ],
      droppedImageNames: [],
      unreadableImageNames: [],
    });
  });

  expect(editorText()).toBe("");
  expect(usePromptStashStore.getState().entries.map((entry) => entry.id)).toEqual([
    "saving-for-question",
  ]);
  usePromptStashStore.getState().takeEntry("saving-for-question");
});

it("restores both stashed versions of a file with the same name and size", async () => {
  const chat = threadProps(ThreadId.make("stash-versions"));
  const files = ["before", "after"].map((id) => ({
    id,
    name: "settings.json",
    mimeType: "application/json",
    sizeBytes: 10,
    attachmentId: `upload-${id}`,
    environmentId,
  }));
  const chips = files.map((file) =>
    formatInlineContextReference(fileContextReference({ ...file, type: "file", file: null })),
  );
  const prompt = `Compare ${chips[0]} with ${chips[1]}`;
  usePromptStashStore.getState().stashEntry({
    id: "compare",
    createdAt: "2026-12-24T00:00:00.000Z",
    prompt,
    attachments: [],
    files,
    droppedImageNames: [],
  });
  await act(async () =>
    root.render(
      <ChatComposer
        {...props}
        {...chat}
        keybindings={stashKeybindings}
        promptRef={{ current: "" }}
      />,
    ),
  );
  await pressStash();
  const restored = draftOf(chat.composerDraftTarget)!;
  expect(restored.files.map((file) => file.uploadedAttachmentId)).toEqual([
    "upload-before",
    "upload-after",
  ]);
  expect(restored.prompt).toBe(prompt);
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

it("explains why a queued edit cannot be scheduled once but can start a repeating task", async () => {
  const edit = DraftId.make("repeat-queue-edit");
  useComposerDraftStore.getState().setPrompt(edit, "Check the stock");
  const schedule = vi.fn(async () => {});
  const repeat = vi.fn();
  await act(async () =>
    root.render(
      <ChatComposer
        {...props}
        {...threadProps(ThreadId.make("repeat-queue"))}
        providerStatuses={[readyProvider]}
        canScheduleMessage
        composerDraftTarget={edit}
        editingQueuedAttachments={[]}
        onScheduleMessage={schedule}
        onRepeatMessage={repeat}
      />,
    ),
  );
  const find = (selector: string, text: string) =>
    [...document.querySelectorAll<HTMLElement>(selector)].find((item) =>
      item.textContent?.includes(text),
    )!;
  await act(async () => host.querySelector<HTMLElement>('[aria-label="Add menu"]')!.click());
  await act(async () => find('[role="menuitem"]', "Schedule message").click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("already queued");
  await act(async () => dialog.querySelector("form")!.requestSubmit());
  expect(schedule).not.toHaveBeenCalled();
  await act(async () => find("button", "Repeat this message").click());
  expect(repeat).toHaveBeenCalledOnce();
  expect(draftOf(edit)?.prompt).toBe("Check the stock");
});

it.each(["Schedule message", "Earlier prompts"])(
  "does not let %s act on the chat draft when the message being edited leaves the queue",
  async (action) => {
    const chat = threadProps(ThreadId.make("queue-dialog"));
    const edit = DraftId.make("queue-edit");
    const store = useComposerDraftStore.getState();
    store.setPrompt(edit, "Check expiry dates");
    store.setPrompt(chat.composerDraftTarget, "Save this for later");
    const render = (editing: boolean) =>
      act(async () =>
        root.render(
          <ChatComposer
            {...props}
            {...chat}
            providerStatuses={[readyProvider]}
            canScheduleMessage
            hasEarlierPrompts
            readPromptHistoryMessages={() => [{ id: "sent", role: "user", text: "Run again" }]}
            composerDraftTarget={editing ? edit : chat.composerDraftTarget}
            editingQueuedAttachments={editing ? [] : null}
          />,
        ),
      );
    await render(true);
    await act(async () => host.querySelector<HTMLElement>('[aria-label="Add menu"]')!.click());
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((element) =>
      element.textContent?.includes(action),
    );
    await act(async () => item!.click());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await render(false);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(editorText()).toBe("Save this for later");
  },
);

it.each(["end", "middle"])(
  "returns to the draft selection from the %s of a queued edit",
  async (position) => {
    const chat = threadProps(ThreadId.make(`queue-cursor-${position}`));
    const edit = DraftId.make(`queue-cursor-edit-${position}`);
    const composer = createRef<ChatComposerHandle>();
    const promptRef = { current: "" };
    const render = (editing: boolean) =>
      act(async () =>
        root.render(
          <ChatComposer
            {...props}
            {...chat}
            composerRef={composer}
            promptRef={promptRef}
            composerDraftTarget={editing ? edit : chat.composerDraftTarget}
            editingQueuedAttachments={editing ? [] : null}
          />,
        ),
      );
    await render(false);
    const editor = host.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!.editor;
    await act(async () => {
      editor.commands.insertContent("Keep this sentence");
      editor.commands.setTextSelection({ from: 6, to: 10 });
    });
    useComposerDraftStore.getState().setPrompt(edit, "The queued message");
    await render(true);
    await act(async () => {
      if (position === "end") composer.current!.focusAtEnd();
      else composer.current!.focusAt(2);
    });
    await render(false);
    expect(draftOf(edit)?.prompt).toBe("The queued message");
    expect(editorText()).toBe("Keep this sentence");
    await act(async () => {
      composer.current!.focus();
      const returned = host.querySelector<HTMLElement & { editor: Editor }>(".tiptap")!.editor;
      returned.commands.insertContent("the");
    });
    expect(editorText()).toBe("Keep the sentence");
  },
);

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

async function fileComposer(id: string, prompt: string) {
  const chat = threadProps(ThreadId.make(id));
  let error: string | null = null;
  useComposerDraftStore.getState().setPrompt(chat.composerDraftTarget, prompt);
  const composer = createRef<ChatComposerHandle>();
  await act(async () =>
    root.render(
      <ChatComposer
        {...props}
        {...chat}
        maxFileAttachmentBytes={1024 * 1024}
        setThreadError={(_, message) => {
          error = message;
        }}
        promptRef={{ current: prompt }}
        composerRef={composer}
        focusComposer={() => composer.current?.focusAtEnd()}
      />,
    ),
  );
  const box = host.querySelector<HTMLElement & { editor: Editor }>(
    '[role="textbox"][aria-label="Message"]',
  )!;
  return { composer, box, draft: () => draftOf(chat.composerDraftTarget)!, error: () => error };
}

it.each(["preview.png", "notes.txt", "clip.mov"])(
  "says which file the Mac could not paste into a remote chat (%s)",
  async (name) => {
    const onlyLargeFile = name === "clip.mov";
    vi.stubGlobal("desktopBridge", {
      readClipboardFiles: async () => [
        { name: "clip.mov", path: "/files/clip.mov", data: null },
        ...(onlyLargeFile ? [] : [{ name: "notes.txt", data: new Uint8Array([1]) }]),
      ],
    });
    const { box, draft, error } = await fileComposer(`partial-paste-${name}`, "Compare");
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(paste, {
      clipboardData: { files: [new File(["x"], name)], types: ["Files"], getData: () => "" },
    });
    await act(async () => void box.dispatchEvent(paste));
    expect(draft().files.map((file) => file.name)).toEqual(onlyLargeFile ? [] : ["notes.txt"]);
    expect(error()).toEqual(expect.stringContaining("clip.mov"));
  },
);

function dispatchLargeTextPaste(box: HTMLElement) {
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.assign(paste, {
    clipboardData: {
      files: [],
      types: ["text/plain"],
      getData: (type: string) => (type === "text/plain" ? "x".repeat(32768) : ""),
    },
  });
  box.dispatchEvent(paste);
}

it("pastes one editable copy on Mac desktop when Shift-Command-V only sends keydown", async () => {
  const { box, draft } = await fileComposer("mac-plain-paste", "A CUT B");
  await act(async () => void box.editor.commands.setTextSelection({ from: 3, to: 6 }));
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  vi.stubGlobal("desktopBridge", { pasteAsText: async () => dispatchLargeTextPaste(box) });
  const key = new KeyboardEvent("keydown", {
    key: "v",
    metaKey: true,
    shiftKey: true,
    cancelable: true,
    bubbles: true,
  });
  await act(async () => void box.dispatchEvent(key));
  expect(draft().prompt).toBe(`A ${"x".repeat(32768)} B`);
  expect(draft().files).toHaveLength(0);
  expect(key.defaultPrevented).toBe(true);
  await act(async () => void box.editor.commands.undo());
  expect(draft().prompt).toBe("A CUT B");
});

it.each(["drop", "large paste"])("places a %s in the middle of the draft", async (source) => {
  const prompt = source === "drop" ? "Check before editing" : "Check this before editing";
  const {
    composer,
    box,
    draft: readDraft,
  } = await fileComposer(source === "drop" ? "drop-file" : "fold-paste", prompt);
  await act(
    async () =>
      void box.editor.commands.setTextSelection(source === "drop" ? 7 : { from: 7, to: 11 }),
  );
  if (source === "drop") {
    await act(async () => composer.current!.addDroppedFiles([new File(["content"], "plan.txt")]));
  } else {
    await act(async () => dispatchLargeTextPaste(box));
  }
  const draft = readDraft();
  expect(draft.files).toHaveLength(1);
  expect(draft.prompt).toBe(
    `Check ${formatInlineContextReference(fileContextReference(draft.files[0]!))} before editing`,
  );
});

it("keeps a long text pasted beside the message box while its caret stands inside the text", async () => {
  const { box, composer, draft } = await fileComposer("paste-beside", "Check before editing");
  await act(async () => void box.editor.commands.setTextSelection(7));
  await act(async () => void composer.current!.pasteTextAtEnd("x".repeat(32768)));
  expect(draft().files).toHaveLength(1);
  expect(draft().prompt.trim()).toBe(
    `Check before editing ${formatInlineContextReference(fileContextReference(draft().files[0]!))}`,
  );
});

it.each([false, true])(
  "focuses the message after a large paste unless another control took focus (search opened: %s)",
  async (openSearch) => {
    const { composer, box, draft } = await fileComposer(`paste-search-${openSearch}`, "Check this");
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    await act(async () => void composer.current!.pasteTextAtEnd("x".repeat(32768)));
    expect(draft().files).toHaveLength(1);
    const search = document.createElement("input");
    host.append(search);
    if (openSearch) search.focus();
    await act(async () => vi.advanceTimersToNextFrame());
    expect(document.activeElement).toBe(openSearch ? search : box);
  },
);

it("does not take focus in the next chat when a large paste finishes", async () => {
  const { composer, draft } = await fileComposer("paste-start", "Check this");
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  await act(async () => void composer.current!.pasteTextAtEnd("x".repeat(32768)));
  expect(draft().files).toHaveLength(1);
  const next = threadProps(ThreadId.make("paste-next"));
  await act(async () =>
    root.render(
      <ChatComposer
        {...props}
        {...next}
        key="next"
        composerRef={composer}
        promptRef={{ current: "" }}
        focusComposer={() => composer.current?.focusAtEnd()}
      />,
    ),
  );
  const search = document.createElement("input");
  host.append(search);
  search.focus();
  await act(async () => vi.advanceTimersToNextFrame());
  expect(document.activeElement).toBe(search);
});

it.each(["chip", "all"])(
  "keeps the right file when pasting over a selection (%s), undoing and redoing",
  async (selection) => {
    const { box, composer, draft } = await fileComposer(`replace-${selection}`, "");
    await act(async () => composer.current!.addDroppedFiles([new File(["first"], "old.txt")]));
    // The caret goes behind the new chip in the next frame, before anybody can select.
    await act(async () => new Promise(requestAnimationFrame));
    await act(async () => {
      if (selection === "all") box.editor.commands.selectAll();
      else box.editor.commands.setTextSelection({ from: 1, to: 2 });
    });
    await act(async () => dispatchLargeTextPaste(box));
    const names = () => draft().files.map((file) => file.name);
    expect(names()).toEqual(["pasted-text.txt"]);
    await act(async () => void box.editor.commands.undo());
    expect(names()).toEqual(["old.txt"]);
    await act(async () => void box.editor.commands.redo());
    expect(names()).toEqual(["pasted-text.txt"]);
  },
);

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

it.each([true, false])(
  "pastes Finder folders as local links, never uploads (local: %s)",
  async (local) => {
    const folder = new File(["directory"], "Photos");
    const note = new File(["text"], "note.txt", { type: "text/plain" });
    const files = [folder, note];
    vi.stubGlobal("desktopBridge", {
      ...(local && { getPathForFile: (file: File) => `/files/${file.name}` }),
      // The desktop read returns only regular files, omitting the folder.
      readClipboardFiles: async () => [
        { name: note.name, size: note.size, data: new Uint8Array([1]) },
      ],
    });
    const { box, draft, error } = await fileComposer(`folder-paste-${local}`, "Read ");
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(paste, {
      clipboardData: {
        files,
        types: ["Files"],
        getData: () => "",
        items: files.map((file) => ({
          kind: "file",
          getAsFile: () => file,
          webkitGetAsEntry: () => ({ isDirectory: file === folder }),
        })),
      },
    });
    await act(async () => void box.dispatchEvent(paste));
    expect(draft().files.map((file) => file.name)).toEqual(["note.txt"]);
    const chip = formatInlineContextReference(fileContextReference(draft().files[0]!));
    expect(draft().prompt).toBe(local ? `Read [Photos](/files/Photos) ${chip} ` : `Read ${chip} `);
    if (local) expect(error()).toBeNull();
    else expect(error()).toMatch(/folder/i);
    await act(async () => void box.editor.commands.undo());
    expect(draft().prompt).toBe("Read ");
    expect(draft().files).toEqual([]);
  },
);

it("keeps pictures in the order they were attached when a later one is ready first", async () => {
  const target = DraftId.make("picture-order");
  const files = ["large.png", "small.png", "last.png"].map(
    (name) => new File([name], name, { type: "image/png" }),
  );
  const ready = new Map(
    files.map((file) => [file, deferred<{ ok: true; file: File; recompressed: false }>()]),
  );
  pictures.prepare = (file) => ready.get(file)!.promise;
  pictures.read = async () => "data:image/png;base64,cG5n";
  const objectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:shot");
  const composer = createRef<ChatComposerHandle>();
  await act(async () =>
    root.render(
      <ChatComposer
        {...props}
        draftId={target}
        composerDraftTarget={target}
        activeThreadId={ThreadId.make("picture-order")}
        promptRef={{ current: "" }}
        composerRef={composer}
      />,
    ),
  );
  const names = () => (draftOf(target)?.images ?? []).map((image) => image.name);
  for (const file of files) await act(async () => composer.current!.addDroppedFiles([file]));
  const finish = (file: File) =>
    act(async () => ready.get(file)!.resolve({ ok: true, file, recompressed: false }));
  await finish(files[1]!);
  expect(names()).toEqual([]);
  await finish(files[0]!);
  expect(names()).toEqual(["large.png", "small.png"]);
  await finish(files[2]!);
  expect(names()).toEqual(["large.png", "small.png", "last.png"]);
  pictures.prepare = null;
  pictures.read = null;
  objectUrl.mockRestore();
});

it.each([
  { preview: "preview.png", names: ["notes.pdf"] },
  { preview: "preview.png", names: ["notes.pdf", "shot.png"] },
  { preview: "notes.pdf", names: ["notes.pdf"] },
  { preview: "notes.pdf", names: ["film.mov", "notes.pdf"] },
  { preview: "preview.png", names: ["film.mov", "shot.png"] },
  { preview: "preview.png", names: ["shot.png", "notes.pdf", "film.mov"] },
])(
  "keeps Finder attachments in paste order before typing ($preview, $names)",
  async ({ preview, names }) => {
    const copied = deferred<ReadonlyArray<object>>();
    const ready = deferred<void>();
    vi.stubGlobal("desktopBridge", {
      readClipboardFiles: () => copied.promise,
      ...(names.includes("film.mov") ? { getPathForFile: () => "" } : {}),
    });
    pictures.prepare = async (file) => {
      await ready.promise;
      return { ok: true, file, recompressed: false };
    };
    pictures.read = async () => "data:image/png;base64,cG5n";
    const objectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:shot");
    try {
      const { box, draft } = await fileComposer(`finder-${preview}-${names.join("-")}`, "Compare ");
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.assign(paste, {
        clipboardData: { files: [new File(["x"], preview)], types: ["Files"], getData: () => "" },
      });
      await act(async () => void box.dispatchEvent(paste));
      await act(async () => void box.editor.commands.insertContent("with "));
      await act(async () =>
        copied.resolve(
          names.map((name) =>
            name === "film.mov"
              ? { name, path: "/files/film.mov", data: null }
              : { name, data: new Uint8Array([1]) },
          ),
        ),
      );
      await act(async () => void box.editor.commands.insertContent("this"));
      await act(async () => ready.resolve());
      const { files, images } = draft();
      expect(files.map((file) => file.name)).toEqual(names.filter((name) => name === "notes.pdf"));
      expect(images.map((file) => file.name)).toEqual(names.filter((name) => name === "shot.png"));
      const chips = names.map((name) => {
        if (name === "film.mov") return "[film.mov](/files/film.mov)";
        return formatInlineContextReference(
          name === "shot.png" ? imageContextReference(images[0]!) : fileContextReference(files[0]!),
        );
      });
      expect(draft().prompt).toBe(`Compare ${chips.join(" ")} with this`);
      await act(async () => void box.editor.commands.insertContent(" too"));
      expect(draft().prompt).toBe(`Compare ${chips.join(" ")} with this too`);
    } finally {
      pictures.prepare = null;
      pictures.read = null;
      objectUrl.mockRestore();
    }
  },
);

it("keeps a pasted picture ahead of a drop while the Mac checks the clipboard", async () => {
  const chat = threadProps(ThreadId.make("clipboard-order"));
  const copied = deferred<ReadonlyArray<object>>();
  vi.stubGlobal("desktopBridge", { readClipboardFiles: () => copied.promise });
  pictures.prepare = async (file) => ({ ok: true, file, recompressed: false });
  pictures.read = async () => "data:image/png;base64,cG5n";
  const objectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:shot");
  const composer = createRef<ChatComposerHandle>();
  const image = (name: string) => new File([name], name, { type: "image/png" });
  const prompt = "Compare ";
  useComposerDraftStore.getState().setPrompt(chat.composerDraftTarget, prompt);
  await act(async () =>
    root.render(
      <ChatComposer {...props} {...chat} promptRef={{ current: prompt }} composerRef={composer} />,
    ),
  );
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.assign(paste, {
    clipboardData: { files: [image("first.png")], types: ["Files"], getData: () => "" },
  });
  const box = host.querySelector<HTMLElement & { editor: Editor }>(
    '[role="textbox"][aria-label="Message"]',
  )!;
  await act(async () => void box.dispatchEvent(paste));
  await act(async () => void box.editor.commands.insertContent("with "));
  await act(async () => composer.current!.addDroppedFiles([image("second.png")]));
  await act(async () => copied.resolve([]));
  pictures.prepare = null;
  pictures.read = null;
  objectUrl.mockRestore();
  const draft = draftOf(chat.composerDraftTarget)!;
  expect(draft.images.map((picture) => picture.name)).toEqual(["first.png", "second.png"]);
  const chips = draft.images.map((picture) =>
    formatInlineContextReference(imageContextReference(picture)),
  );
  expect(draft.prompt).toBe(`Compare ${chips[0]} with ${chips[1]} `);
});

// Chromium offers a photo that is still on its way from the phone as an item without a file, or as
// an empty one.
it.each(["no file", "an empty file"])(
  "says so when a pasted phone photo is %s yet",
  async (kind) => {
    const chat = threadProps(ThreadId.make(`phone-photo-${kind === "no file" ? "none" : "empty"}`));
    const setThreadError = vi.fn();
    await act(async () =>
      root.render(<ChatComposer {...props} {...chat} setThreadError={setThreadError} />),
    );
    const files = kind === "no file" ? [] : [new File([], "image.png", { type: "image/png" })];
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(paste, {
      clipboardData: {
        files,
        items: [{ kind: "file", type: "image/png", getAsFile: () => files[0] ?? null }],
        types: ["Files"],
        getData: () => "",
      },
    });
    const box = host.querySelector<HTMLElement>('[role="textbox"][aria-label="Message"]')!;
    await act(async () => void box.dispatchEvent(paste));
    expect(paste.defaultPrevented).toBe(true);
    expect(setThreadError).toHaveBeenLastCalledWith(
      chat.activeThreadId,
      "The picture is still being copied. Paste again in a moment.",
    );
    expect(draftOf(chat.composerDraftTarget)?.images ?? []).toEqual([]);
  },
);

it.each([
  { modifier: {}, sent: 0, what: "Enter picks" },
  { modifier: { ctrlKey: true }, sent: 1, what: "Ctrl+Enter sends beside" },
])("$what the suggestion that is open", async ({ modifier, sent }) => {
  const onSend = vi.fn();
  const chat = threadProps(ThreadId.make(`menu-enter-${sent}`));
  useComposerDraftStore.getState().setPrompt(chat.composerDraftTarget, "/mod");
  const composer = createRef<ChatComposerHandle>();
  await act(async () =>
    root.render(
      <ChatComposer
        {...props}
        {...chat}
        providerStatuses={[readyProvider]}
        onSend={onSend}
        promptRef={{ current: "/mod" }}
        composerRef={composer}
        focusComposer={() => composer.current?.focusAtEnd()}
      />,
    ),
  );
  await act(async () => composer.current!.focusAtEnd());
  expect(document.querySelector('[role="option"]')).not.toBeNull();
  const box = host.querySelector<HTMLElement>('[role="textbox"][aria-label="Message"]')!;
  await act(
    async () =>
      void box.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          keyCode: 13,
          ...modifier,
          bubbles: true,
          cancelable: true,
        }),
      ),
  );
  expect(onSend).toHaveBeenCalledTimes(sent);
});

describe("a paste of words and files", () => {
  const png = (name = "image.png", bytes = name) => new File([bytes], name, { type: "image/png" });
  async function pasteInto(box: HTMLElement, files: File[], text: string, html = "") {
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(paste, {
      clipboardData: {
        files,
        types: ["Files", "text/plain"],
        getData: (type: string) => ({ "text/plain": text, "text/html": html })[type] ?? "",
      },
    });
    await act(async () => void box.dispatchEvent(paste));
  }
  const pressUndo = (box: HTMLElement) =>
    act(
      async () =>
        void box.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "z",
            keyCode: 90,
            [navigator.platform.includes("Mac") ? "metaKey" : "ctrlKey"]: true,
            bubbles: true,
            cancelable: true,
          }),
        ),
    );
  /** The words of the message, with every chip shown as its file name in brackets. */
  const words = (prompt: string) => prompt.replace(/!?\[([^\]]+)\]\([^)]*\)/g, "[$1]");
  let ready: ReturnType<typeof deferred<void>>;

  beforeEach(() => {
    ready = deferred<void>();
    pictures.prepare = async (file) => {
      await ready.promise;
      return { ok: true, file, recompressed: false };
    };
    pictures.read = async () => "data:image/png;base64,cG5n";
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:shot");
  });
  afterEach(() => {
    pictures.prepare = null;
    pictures.read = null;
    vi.mocked(URL.createObjectURL).mockRestore();
  });

  const select = (box: HTMLElement & { editor: Editor }, from: number, to: number) =>
    act(async () => void box.editor.commands.setTextSelection({ from, to }));

  async function removeAll() {
    await act(async () => host.querySelector<HTMLElement>('[aria-label="Add menu"]')!.click());
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((element) =>
      element.textContent?.includes("Remove all attachments"),
    );
    expect(item).toBeDefined();
    await act(async () => item!.click());
  }

  const undoRemoval = () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Undo removing attachments"]');

  it("undoes removing shelf pictures, chips and files as a single edit", async () => {
    ready.resolve();
    const { box, draft } = await fileComposer("remove-all-mixed", "");
    await pasteInto(box, [png("first.png")], "");
    await pasteInto(box, [png("second.png"), new File(["note"], "note.txt")], "Compare");
    const original = draft();
    expect(original.images).toHaveLength(2);
    expect(original.files).toHaveLength(1);
    await removeAll();
    expect(draft()).toMatchObject({
      prompt: "Compare",
      files: [],
      images: [],
      persistedAttachments: [],
    });
    await act(async () => undoRemoval()!.click());
    expect(draft().prompt).toBe(original.prompt);
    expect(draft().files).toEqual(original.files);
    expect(draft().images.map((i) => i.id)).toEqual(original.images.map((i) => i.id));
    expect(undoRemoval()).toBeNull();
    await act(async () => void box.editor.commands.redo());
    expect(draft()).toMatchObject({ prompt: "Compare", files: [], images: [] });
    await pressUndo(box);
    expect(draft().prompt).toBe(original.prompt);
    expect(draft().images.map((i) => i.id)).toEqual(original.images.map((i) => i.id));
    expect(draft().files).toEqual(original.files);
  });

  it("restores both uploaded versions of a file and every occurrence, leaving other edits alone", async () => {
    const id = "remove-uploaded";
    const target = threadProps(ThreadId.make(id)).composerDraftTarget;
    const files = ["before", "after"].map((id) => ({
      id,
      type: "file" as const,
      name: "config.json",
      mimeType: "application/json",
      sizeBytes: 20,
      file: null,
      uploadedAttachmentId: "upload-" + id,
      uploadEnvironmentId: environmentId,
    }));
    useComposerDraftStore.getState().addFiles(target, files, { allowDuplicates: true });
    const [a, b] = files.map((file) => formatInlineContextReference(fileContextReference(file)));
    const prompt = `Compare ${a} with ${b} then check ${a} again`;
    const { box, draft } = await fileComposer(id, prompt);
    await removeAll();
    expect(draft()).toMatchObject({ prompt: "Compare with then check again", files: [] });
    await act(async () => void box.editor.commands.insertContent(" now"));
    expect(undoRemoval()).toBeNull();
    await pressUndo(box);
    expect(draft().files).toHaveLength(0);
    await pressUndo(box);
    expect(draft().prompt).toBe(prompt);
    expect(draft().files).toEqual(files);
  });

  it("waits for incoming files and leaves terminal selections in the message", async () => {
    const id = "remove-pending";
    const key = composerTargetKey(threadProps(ThreadId.make(id)).composerDraftTarget);
    const { composer, draft } = await fileComposer(id, "Check");
    await act(async () =>
      composer.current!.addTerminalContext({
        terminalLabel: "Terminal 1",
        terminalId: "shell",
        lineStart: 1,
        lineEnd: 2,
        text: "Build passed",
      }),
    );
    const terminal = draft().terminalContexts;
    expect(terminal).toHaveLength(1);
    await act(async () =>
      composer.current!.addDroppedFiles([new File(["a"], "a.txt"), new File(["b"], "b.txt")]),
    );
    pendingDraftWork.begin(key);
    try {
      await removeAll();
      expect(draft().files).toHaveLength(2);
      expect(undoRemoval()).toBeNull();
    } finally {
      pendingDraftWork.end(key);
    }
    await removeAll();
    expect(draft().files).toEqual([]);
    expect(draft().terminalContexts).toEqual(terminal);
    expect(draft().prompt).toContain("t3-context://v1/terminal/");
  });

  it("never publishes half a removal or restores dangling file chips after eviction", async () => {
    const id = "remove-evicted";
    const { composer, draft } = await fileComposer(id, "Read");
    await act(async () =>
      composer.current!.addDroppedFiles([new File(["a"], "a.txt"), new File(["b"], "b.txt")]),
    );
    expect(draft().files).toHaveLength(2);
    const counts = new Set<number>();
    const unsubscribe = useComposerDraftStore.subscribe(() =>
      counts.add(draft()?.files.length ?? 0),
    );
    try {
      await removeAll();
    } finally {
      unsubscribe();
    }
    expect(counts.has(1)).toBe(false);
    const remaining = draft().prompt;
    await act(async () => root.render(null));
    const reopened = await fileComposer(id, remaining);
    await pressUndo(reopened.box);
    expect(reopened.draft().prompt).toBe(remaining);
    expect(reopened.draft().files).toEqual([]);
  });

  it("restores a draft that held only thumbnails, with no chips to undo", async () => {
    ready.resolve();
    const { box, draft } = await fileComposer("remove-all-shelf", "");
    await pasteInto(box, [png("one.png"), png("two.png")], "");
    const original = draft();
    await removeAll();
    expect(draft()?.images ?? []).toEqual([]);
    await pressUndo(box);
    expect(draft().images.map((i) => i.id)).toEqual(original.images.map((i) => i.id));
    expect(draft().prompt).toBe("");
    await pressUndo(box);
    expect(draft()?.images ?? []).toEqual([]);
  });

  it("releases removed uploads on send or target switch, while keeping undone uploads across eviction", async () => {
    const { useAttachmentUploadStore } = await import("../../lib/attachmentUploadQueue");
    const seedUploaded = (id: string) => {
      const target = threadProps(ThreadId.make(id)).composerDraftTarget;
      const files = ["first", "second"].map((suffix) => {
        const fileId = `${id}-${suffix}`;
        useAttachmentUploadStore.setState((state) => ({
          uploadsByImageId: {
            ...state.uploadsByImageId,
            [fileId]: {
              status: "ready",
              environmentId,
              attachmentId: `pending-${fileId}`,
            },
          },
        }));
        return {
          id: fileId,
          type: "file" as const,
          name: `${suffix}.txt`,
          mimeType: "text/plain",
          sizeBytes: 10,
          file: null,
          uploadedAttachmentId: `pending-${fileId}`,
          uploadEnvironmentId: environmentId,
        };
      });
      useComposerDraftStore.getState().addFiles(target, files, { allowDuplicates: true });
      const prompt = `Keep ${files.map((f) => formatInlineContextReference(fileContextReference(f))).join(" ")}`;
      return { files, prompt };
    };

    // 1. Undone removal keeps uploads even after composer eviction.
    const kept = seedUploaded("remove-undo-kept");
    const keptComposer = await fileComposer("remove-undo-kept", kept.prompt);
    await removeAll();
    await act(async () => undoRemoval()!.click());
    await act(async () => root.render(null));
    await Promise.resolve();
    for (const file of kept.files) {
      expect(useAttachmentUploadStore.getState().uploadsByImageId[file.id]?.status).toBe("ready");
    }

    // 2. Switching draft targets on the same mounted composer releases removed uploads.
    const switched = seedUploaded("remove-switch-target");
    await fileComposer("remove-switch-target", switched.prompt);
    await removeAll();
    await fileComposer("remove-switch-next", "Other chat");
    await Promise.resolve();
    for (const file of switched.files) {
      expect(useAttachmentUploadStore.getState().uploadsByImageId[file.id]).toBeUndefined();
    }

    // 3. Sending the draft releases removed uploads without waiting for eviction.
    const sent = seedUploaded("remove-then-send");
    const sentChat = threadProps(ThreadId.make("remove-then-send"));
    const onSend = vi.fn();
    useComposerDraftStore.getState().setPrompt(sentChat.composerDraftTarget, sent.prompt);
    await act(async () =>
      root.render(
        <ChatComposer
          {...props}
          {...sentChat}
          providerStatuses={[readyProvider]}
          maxFileAttachmentBytes={1024 * 1024}
          promptRef={{ current: sent.prompt }}
          onSend={onSend}
        />,
      ),
    );
    await removeAll();
    const sendButton = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => sendButton.click());
    expect(onSend).toHaveBeenCalledTimes(1);
    for (const file of sent.files) {
      expect(useAttachmentUploadStore.getState().uploadsByImageId[file.id]).toBeUndefined();
    }
    void keptComposer;
  });

  it("goes in and out with one undo, also in the middle of a message", async () => {
    const { box, draft } = await fileComposer("caption-undo", "A CUT B");
    await select(box, 3, 6);
    await pasteInto(box, [png()], "caption");
    expect(words(draft().prompt)).toBe("A caption [image.png] B");
    await act(async () => ready.resolve());
    expect(draft().images.map((image) => image.name)).toEqual(["image.png"]);

    await act(async () => void box.editor.commands.undo());
    expect(draft().prompt).toBe("A CUT B");
    expect(draft().images).toEqual([]);

    await act(async () => void box.editor.commands.redo());
    expect(words(draft().prompt)).toBe("A caption [image.png] B");
    expect(draft().images.map((image) => image.name)).toEqual(["image.png"]);
  });

  it("leaves an empty message empty again", async () => {
    const { box, draft } = await fileComposer("caption-empty", "");
    await pasteInto(box, [png()], "caption");
    await act(async () => ready.resolve());
    expect(draft().images).toHaveLength(1);
    await act(async () => void box.editor.commands.undo());
    expect(draft()?.prompt ?? "").toBe("");
    expect(draft()?.images ?? []).toEqual([]);
  });

  it("pastes Safari's embedded picture with the selection, without loading linked images", async () => {
    ready.resolve();
    const { box, draft } = await fileComposer("safari-picture", "");
    const photo = btoa("p".repeat(3_000));
    // A page fills the places of pictures still to load with tiny blanks.
    const html = `<span>Ocean </span><img src="data:image/png;base64,${photo}"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=="><img src="https://example.com/pixel.png"><span>dusk</span>`;
    await pasteInto(box, [], "Ocean dusk", html);
    expect(words(draft().prompt)).toBe("Ocean dusk [image.png] ");
    expect(draft().images.map((image) => image.sizeBytes)).toEqual([3_000]);
    await pressUndo(box);
    expect(draft()?.prompt ?? "").toBe("");
    expect(draft()?.images ?? []).toEqual([]);
    await act(async () => void box.editor.commands.redo());
    expect(words(draft().prompt)).toBe("Ocean dusk [image.png] ");
    expect(draft().images).toHaveLength(1);
  });

  it("uses real clipboard files first and leaves malformed embedded pictures out", async () => {
    ready.resolve();
    const { box, draft } = await fileComposer("safari-mixed", "");
    await pasteInto(box, [], "Hello", '<img src="data:image/png;base64,!!!!">');
    expect(draft().prompt).toBe("Hello");
    const embedded = `<img src="data:image/png;base64,${btoa("p".repeat(3_000))}">`;
    await pasteInto(box, [png("photo.png")], " world", embedded);
    expect(draft().images.map((image) => image.name)).toEqual(["photo.png"]);
  });

  it("does not bring a picture that was undone while it was still being read", async () => {
    const { box, draft } = await fileComposer("caption-pending", "A CUT B");
    await select(box, 3, 6);
    await pasteInto(box, [png()], "caption");
    await act(async () => void box.editor.commands.undo());
    await act(async () => ready.resolve());
    expect(draft().prompt).toBe("A CUT B");
    expect(draft().images).toEqual([]);
    // Undo took it, so redo has it.
    await act(async () => void box.editor.commands.redo());
    expect(words(draft().prompt)).toBe("A caption [image.png] B");
    expect(draft().images.map((image) => image.name)).toEqual(["image.png"]);
  });

  it.each(["key", "menu"])("gives up a paste undone by %s while the Mac reads it", async (undo) => {
    const copied = deferred<ReadonlyArray<object>>();
    vi.stubGlobal("desktopBridge", { readClipboardFiles: () => copied.promise });
    const { box, draft } = await fileComposer(`caption-clipboard-${undo}`, "A ");
    await act(async () => void box.editor.commands.insertContent("CUT B"));
    await pasteInto(box, [png()], "caption");
    if (undo === "key") await pressUndo(box);
    else {
      box.editor.view.focus();
      const event = new InputEvent("beforeinput", { inputType: "historyUndo", cancelable: true });
      await act(async () => void box.dispatchEvent(event));
    }
    expect(draft().prompt).toBe("A CUT B");
    await act(async () => copied.resolve([]));
    await act(async () => ready.resolve());
    expect(draft().prompt).toBe("A CUT B");
    expect(draft().images).toEqual([]);
    // The next undo is an ordinary one again.
    await pressUndo(box);
    expect(draft().prompt).toBe("A ");
  });

  it("gives up a picture alone when undone before it is ready", async () => {
    const { box, draft } = await fileComposer("picture-pending", "A CUT B");
    await pasteInto(box, [png()], "");
    await pressUndo(box);
    await act(async () => ready.resolve());
    expect(draft().prompt).toBe("A CUT B");
    expect(draft().images).toEqual([]);
  });

  it("undoes a paste of pictures on the shelf without reaching into older edits", async () => {
    ready.resolve();
    const { box, draft } = await fileComposer("picture-only", "");
    const names = () => (draft()?.images ?? []).map((image) => image.name);
    await pasteInto(box, [png("first.png")], "");
    await pasteInto(box, [png("second.png"), png("third.png")], "");
    expect(names()).toEqual(["first.png", "second.png", "third.png"]);
    expect(draft().prompt).toBe("");
    await act(async () => void box.editor.commands.insertContent("Look"));
    await pressUndo(box);
    expect(draft().prompt).toBe("");
    expect(names()).toHaveLength(3);
    await pressUndo(box);
    expect(names()).toEqual(["first.png"]);
    await pressUndo(box);
    expect(names()).toEqual([]);
    await act(async () => void box.editor.commands.redo());
    expect(names()).toEqual(["first.png"]);
    await act(async () => void box.editor.commands.redo());
    expect(names()).toEqual(["first.png", "second.png", "third.png"]);
    await act(async () => void box.editor.commands.redo());
    expect(draft().prompt).toBe("Look");
  });

  it("a redo does not bring back a picture that was sent", async () => {
    ready.resolve();
    const { box, draft } = await fileComposer("picture-sent", "");
    const target = threadProps(ThreadId.make("picture-sent")).composerDraftTarget;
    await pasteInto(box, [png("shot.png")], "");
    await pressUndo(box);
    await act(async () => void box.editor.commands.redo());
    expect(draft().images).toHaveLength(1);
    await act(async () => useComposerDraftStore.getState().clearComposerContent(target));
    expect(draft()?.images ?? []).toEqual([]);
    await pressUndo(box);
    await act(async () => void box.editor.commands.redo());
    expect(draft()?.images ?? []).toEqual([]);
  });

  it("takes the picture and file together when Finder pastes both into an empty box", async () => {
    ready.resolve();
    const { box, draft } = await fileComposer("picture-and-file", "");
    await pasteInto(box, [png(), new File(["note"], "note.txt")], "");
    expect(draft().images).toHaveLength(1);
    expect(draft().files).toHaveLength(1);
    await pressUndo(box);
    expect(draft()?.images ?? []).toEqual([]);
    expect(draft()?.files ?? []).toEqual([]);
    await act(async () => void box.editor.commands.redo());
    expect(draft().images).toHaveLength(1);
    expect(draft().files).toHaveLength(1);
  });

  it("keeps the place it was pasted at while the person types on", async () => {
    const copied = deferred<ReadonlyArray<object>>();
    vi.stubGlobal("desktopBridge", { readClipboardFiles: () => copied.promise });
    const { box, draft } = await fileComposer("caption-typed", "Look: ");
    await pasteInto(box, [png()], "caption");
    await act(async () => void box.editor.commands.insertContent("then"));
    await act(async () => copied.resolve([]));
    await act(async () => void box.editor.commands.insertContent(" this"));
    await act(async () => ready.resolve());
    expect(words(draft().prompt)).toBe("Look: caption [image.png] then this");
  });

  it.each([
    ["the names Finder adds", "notes.txt\rpixel.png", "[notes.txt] [pixel.png] "],
    ["names without their endings", "notes\npixel", "[notes.txt] [pixel.png] "],
    ["words of its own", "see these", "see these [notes.txt] [pixel.png] "],
  ])("compares the text with the files the Mac finds: %s", async (name, text, expected) => {
    vi.stubGlobal("desktopBridge", {
      readClipboardFiles: async () => [
        { name: "notes.txt", data: new Uint8Array([1]) },
        { name: "pixel.png", data: new Uint8Array([2]) },
      ],
    });
    ready.resolve();
    const { box, draft } = await fileComposer(`finder-names-${name}`, "Compare ");
    await pasteInto(box, [png()], text);
    expect(words(draft().prompt)).toBe(`Compare ${expected}`);
    expect(draft().files.map((file) => file.name)).toEqual(["notes.txt"]);
    expect(draft().images.map((image) => image.name)).toEqual(["pixel.png"]);
  });

  it.each(["before", "after"])(
    "takes a picture beside an answer back with its words, undone %s it is ready",
    async (when) => {
      const chat = threadProps(ThreadId.make(`caption-answer-${when}`));
      await act(async () =>
        root.render(<QuestionComposer {...chat} supportsQuestionAttachments />),
      );
      const box = host.querySelector<HTMLElement & { editor: Editor }>(
        '[role="textbox"][aria-label="Message"]',
      )!;
      const images = () =>
        Object.entries(useComposerDraftStore.getState().draftsByThreadKey)
          .filter(([key]) => key.includes(`ask-${chat.activeThreadId}`))
          .flatMap(([, draft]) => draft.images.map((image) => image.name));
      await pasteInto(box, [png()], "caption");
      expect(editorText()).toBe("caption");
      if (when === "after") {
        await act(async () => ready.resolve());
        expect(images()).toEqual(["image.png"]);
      }
      await act(async () => void box.editor.commands.undo());
      await act(async () => ready.resolve());
      expect(editorText()).toBe("");
      expect(images()).toEqual([]);
    },
  );

  it.each(["another chat is opened", "the chat is closed", "the picture is taken out"])(
    "keeps the words when %s while the Mac reads the clipboard",
    async (event) => {
      const copied = deferred<ReadonlyArray<object>>();
      vi.stubGlobal("desktopBridge", { readClipboardFiles: () => copied.promise });
      const { box, draft } = await fileComposer(`caption-${event}`, "Look at");
      await pasteInto(box, [png()], "this one");
      const target = threadProps(ThreadId.make(`caption-${event}`)).composerDraftTarget;
      if (event === "another chat is opened") {
        const other = threadProps(ThreadId.make("caption-other"));
        await act(async () =>
          root.render(<ChatComposer {...props} {...other} promptRef={{ current: "" }} />),
        );
      } else if (event === "the chat is closed") {
        await act(async () => root.render(null));
      } else {
        await act(async () => cancelPreparingComposerImages(composerTargetKey(target)));
      }
      await act(async () => copied.resolve([]));
      await act(async () => ready.resolve());
      const kept = event !== "the picture is taken out";
      expect(words(draft().prompt).replace(/\s+/g, " ").trim()).toBe(
        kept ? "Look at this one [image.png]" : "Look atthis one",
      );
      expect(draft().images).toHaveLength(kept ? 1 : 0);
      expect(draftOf(threadProps(ThreadId.make("caption-other")).composerDraftTarget)).toBeFalsy();
    },
  );

  it("takes the chip away again when the picture cannot be read", async () => {
    pictures.prepare = async () => ({ ok: false, reason: "unreadable" }) as never;
    const { box, draft, error } = await fileComposer("caption-broken", "A ");
    await pasteInto(box, [png()], "caption");
    expect(draft().prompt.trim()).toBe("A caption");
    expect(error()).toContain("could not be read");
  });

  it("keeps the words when the message has no room for the picture", async () => {
    const { box, composer, draft, error } = await fileComposer("caption-full", "");
    const full = Array.from(
      { length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS },
      (_, index) => new File([`${index}`], `${index}.txt`),
    );
    await act(async () => composer.current!.addDroppedFiles(full));
    const before = draft().prompt;
    await pasteInto(box, [png()], "caption");
    await act(async () => ready.resolve());
    expect(draft().prompt.trim()).toBe(`${before.trim()} caption`);
    expect(draft().images).toEqual([]);
    expect(error()).not.toBeNull();
  });

  it("names every file of one drop that was left out, and counts those over the limit", async () => {
    pictures.prepare = async () => ({ ok: false, reason: "unreadable" }) as never;
    const { composer, draft, error } = await fileComposer("drop-left-out", "");
    const texts = Array.from(
      { length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS + 1 },
      (_, index) => new File([`${index}`], `${index}.txt`),
    );
    await act(async () =>
      composer.current!.addDroppedFiles([new File([], "empty.txt"), png("torn.png"), ...texts]),
    );
    await act(async () => ready.resolve());
    expect(draft().files).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1);
    expect(error()).toContain("'empty.txt' is empty or could not be read.");
    expect(error()).toContain("2 files were left out");
    expect(error()).toContain("'torn.png' could not be read as an image.");
  });

  it("keeps both chips when the same picture is pasted twice with words", async () => {
    ready.resolve();
    const { box, draft } = await fileComposer("caption-twice", "");
    await pasteInto(box, [png()], "one");
    await pasteInto(box, [png()], "two");
    expect(words(draft().prompt)).toBe("one [image.png] two [image.png] ");
    expect(draft().images).toHaveLength(2);
  });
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

it("puts what is added behind a code block on a line of its own", async () => {
  const chat = threadProps(ThreadId.make("chip-after-code"));
  const prompt = "Why?\n```ts\nconst a = 1;\n```";
  useComposerDraftStore.getState().setPrompt(chat.composerDraftTarget, prompt);
  const composer = createRef<ChatComposerHandle>();
  await act(async () =>
    root.render(
      <RouterContextProvider router={emptyRouter()}>
        <ChatComposer {...props} {...chat} promptRef={{ current: prompt }} composerRef={composer} />
      </RouterContextProvider>,
    ),
  );
  await act(async () => {
    composer.current!.insertTextAtEnd("[a.ts](src/a.ts) ", { ensureLeadingBoundary: true });
  });
  expect(draftOf(chat.composerDraftTarget)?.prompt).toBe(`${prompt}\n[a.ts](src/a.ts) `);
});

it("keeps a dropped folder when the caret stands in the middle of the text", async () => {
  const chat = threadProps(ThreadId.make("folder-mid-text"));
  useComposerDraftStore.getState().setPrompt(chat.composerDraftTarget, "Look at this folder");
  const composer = createRef<ChatComposerHandle>();
  const promptRef = { current: "Look at this folder" };
  vi.stubGlobal("desktopBridge", { getPathForFile: () => "/home/me/photos" });
  try {
    await act(async () =>
      root.render(
        <RouterContextProvider router={emptyRouter()}>
          <ChatComposer
            {...props}
            {...chat}
            promptRef={promptRef}
            composerRef={composer}
            focusComposer={() => composer.current?.focusAtEnd()}
          />
        </RouterContextProvider>,
      ),
    );
    await act(async () => composer.current!.focusAt(4));
    await act(async () => composer.current!.addDroppedFolders([new File([], "photos")]));
    expect(draftOf(chat.composerDraftTarget)?.prompt).toBe(
      "Look at this folder [photos](/home/me/photos) ",
    );
  } finally {
    vi.unstubAllGlobals();
  }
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

it.each(["before typing", "midway", "while away"])(
  "keeps another device's words that arrived %s while answering a question here",
  async (when) => {
    const chat = threadProps(ThreadId.make("two-answers"));
    const store = useComposerDraftStore.getState();
    const requestId = `ask-${chat.activeThreadId}`;
    usePendingUserInputDraftStore.getState().setAnswersByRequestKey({ [requestId]: {} });
    const show = () => act(async () => root.render(<QuestionComposer {...chat} />));
    const write = (words: string) =>
      act(async () => {
        const editor = host.querySelector<HTMLElement & { editor: Editor }>(
          '[role="textbox"][aria-label="Message"]',
        )!.editor;
        editor.commands.insertContent(words);
      });
    await show();
    if (when !== "before typing") await write("Purple");
    if (when === "while away") await act(async () => root.render(null));
    await act(async () => store.setPrompt(chat.composerDraftTarget, "Orange mountain"));
    if (when === "while away") await show();
    await write(when === "before typing" ? "Purple river" : " river");
    expect(editorText()).toBe("Purple river");
    // Successful submission clears only a prompt that holds the submitted answer.
    await act(async () => root.render(<QuestionComposer {...chat} answered />));
    expect(editorText()).toBe("Orange mountain");
  },
);

it("leaves a chat's inline comment in place when a question takes over its words", async () => {
  const chat = threadProps(ThreadId.make("question-inline-comment"));
  const store = useComposerDraftStore.getState();
  const chip = formatInlineContextReference(reviewCommentContextReference(codeComment));
  const prompt = `Before ${chip} after`;
  store.addReviewComment(chat.composerDraftTarget, codeComment);
  store.setPrompt(chat.composerDraftTarget, prompt);
  usePendingUserInputDraftStore.getState().setAnswersByRequestKey({
    [`ask-${chat.activeThreadId}`]: { how: { customAnswer: "Before  after" } },
  });
  await act(async () => root.render(<QuestionComposer {...chat} />));
  expect(editorText()).toBe("Before  after");
  expect(draftOf(chat.composerDraftTarget)?.prompt).toBe(prompt);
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

it("keeps the order of two dropped chats when the first computer answers last", async () => {
  const awake = deferred<void>();
  const transcript = vi
    .spyOn(orchestrationEnvironment.threadTranscript, "run")
    .mockImplementation(async (_, { input }) => {
      if (input.threadId === "First") await awake.promise;
      return AsyncResult.success({
        threadId: input.threadId,
        title: input.threadId,
        updatedAt: DateTime.makeUnsafe("2026-12-24T00:00:00.000Z"),
        items: [],
      }) as never;
    });
  try {
    const { draft, box } = await fileComposer("chat-drop-order", "Compare ");
    const refs = ["First", "Second"].map((id) => ({
      environmentId: EnvironmentId.make("far"),
      threadId: ThreadId.make(id),
    }));
    await act(async () => {
      host
        .querySelector("form")!
        .dispatchEvent(new CustomEvent(THREAD_CONTEXT_DROP_EVENT, { detail: refs }));
    });
    expect(draft().prompt).toContain("Second");
    await act(async () => void box.editor.commands.insertContent("please"));
    await act(async () => awake.resolve());
    expect(draft().files.map((file) => file.name)).toEqual([
      expect.stringMatching(/^First/),
      expect.stringMatching(/^Second/),
    ]);
    expect(draft().prompt).toMatch(/^Compare .*First.*Second.*please$/);
    await act(async () => void box.editor.commands.insertContent("!"));
    expect(draft().prompt).toMatch(/please!$/);
  } finally {
    transcript.mockRestore();
  }
});

it("inserts a slow transcript before a picture dropped while it loads", async () => {
  const awake = deferred<void>();
  const ref = { environmentId: EnvironmentId.make("far"), threadId: ThreadId.make("first") };
  const transcript = vi
    .spyOn(orchestrationEnvironment.threadTranscript, "run")
    .mockImplementation(async () => {
      await awake.promise;
      return AsyncResult.success({
        threadId: ref.threadId,
        title: "First",
        updatedAt: DateTime.makeUnsafe(0),
        items: [],
      }) as never;
    });
  pictures.prepare = async (file) => ({ ok: true, file, recompressed: false });
  pictures.read = async () => "data:image/png;base64,cG5n";
  const urls = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:shot");
  try {
    const { draft, composer } = await fileComposer("chat-then-picture", "Compare ");
    await act(async () => {
      host
        .querySelector("form")!
        .dispatchEvent(new CustomEvent(THREAD_CONTEXT_DROP_EVENT, { detail: [ref] }));
    });
    await act(async () =>
      composer.current!.addDroppedFiles([new File(["photo"], "later.png", { type: "image/png" })]),
    );
    expect(draft().prompt).toContain("later.png");
    await act(async () => awake.resolve());
    expect(draft().prompt).toMatch(/^Compare .*First.*later\.png/);
  } finally {
    pictures.prepare = null;
    pictures.read = null;
    urls.mockRestore();
    transcript.mockRestore();
  }
});

it("keeps a slow mixed file and picture drop ahead of the next file", async () => {
  const ready = deferred<void>();
  pictures.prepare = async (file) => {
    await ready.promise;
    return { ok: true, file, recompressed: false };
  };
  pictures.read = async () => "data:image/png;base64,cG5n";
  const urls = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:shot");
  try {
    const { draft, composer } = await fileComposer("mixed-drop-order", "Compare ");
    await act(async () =>
      composer.current!.addDroppedFiles([
        new File(["first"], "a.txt"),
        new File(["photo"], "b.png", { type: "image/png" }),
      ]),
    );
    await act(async () => composer.current!.addDroppedFiles([new File(["last"], "c.txt")]));
    expect(draft().prompt).toContain("c.txt");
    await act(async () => ready.resolve());
    expect(draft().files.map((file) => file.name)).toEqual(["a.txt", "c.txt"]);
    expect(draft().prompt).toMatch(/^Compare .*a\.txt.*b\.png.*c\.txt/);
  } finally {
    pictures.prepare = null;
    pictures.read = null;
    urls.mockRestore();
  }
});

it("does not send just the words while a saved picture is still loading", async () => {
  const target = DraftId.make("picture-loading");
  const store = useComposerDraftStore.getState();
  const picture = { id: "picture", name: "one.png", mimeType: "image/png", sizeBytes: 5 };
  store.setPrompt(target, "See the picture");
  await store.syncPersistedAttachments(target, [{ ...picture, dataUrl: "" }]);
  let finish!: () => void;
  const reading = new Promise<void>((resolve) => (finish = resolve));
  const files = makeUnsentAttachments({
    storage: {
      list: async () => {
        await reading;
        return [];
      },
      read: async () => undefined,
      put: async () => {},
      remove: async () => {},
    },
    marks: localStorage,
  });
  const opening = files.start();
  const send = vi.fn();
  const notice = vi.spyOn(toastManager, "add").mockReturnValue("notice");
  try {
    await act(async () =>
      root.render(
        <ChatComposer
          {...props}
          composerDraftTarget={target}
          providerStatuses={[readyProvider]}
          onSend={send}
        />,
      ),
    );
    const submit = () => {
      const form = host.querySelector<HTMLButtonElement>('button[type="submit"]')!.form!;
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    };
    await act(async () => submit());
    expect(send).not.toHaveBeenCalled();
    expect(store.getComposerDraft(target)?.prompt).toBe("See the picture");
    await act(async () => {
      store.addImage(target, {
        ...picture,
        type: "image",
        file: new File(["bytes"], picture.name, { type: picture.mimeType }),
        previewUrl: "blob:one",
      });
    });
    await act(async () => {
      finish();
      await opening;
      await files.isPictureKept(picture.id);
    });
    await act(async () => submit());
    expect(send).toHaveBeenCalledOnce();
  } finally {
    finish();
    notice.mockRestore();
    await act(async () => store.clearComposerContent(target));
  }
});
