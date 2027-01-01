import { shouldShowPlanFollowUpPrompt } from "@t3tools/client-runtime/state/proposed-plan";
import { presentPendingBackgroundWork } from "@t3tools/client-runtime/state/thread-execution";
import {
  applyOrchestrationV2ProjectionEvent,
  replaceVisibleTurnItem,
} from "@t3tools/client-runtime/state/orchestration-v2-projection";
import {
  deriveTimelineWorking,
  isOnlySending,
  findRecordedWorktreeSetup,
  resolveVisibleWorktreeSetup,
} from "./ChatView.logic";
import { derivePhase, deriveTimelineEntriesFromVisibleTurnItems } from "../session-logic";
import {
  recallCheckoutIsRepo,
  rememberCheckoutIsRepo,
  threadShellHasStarted,
  threadStatusLineKind,
} from "./ChatView.logic";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";
import { deriveProviderInstanceEntries, NO_PROVIDER_MODEL_SELECTION } from "../providerInstances";
import { harnessMascotAgentId, harnessMascotForDriver } from "@t3tools/shared/harnessMascots";
import type { RightPanelSurface } from "../rightPanelStore";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  RunId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2DomainEvent,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import type { CodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { Atom, AsyncResult } from "effect/reactivity";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadDetails } from "../state/threads";
import { backUpRewind, takeRewind } from "./chat/rewindBackup";

import type { ChatMessage, Thread, TurnDiffSummary } from "../types";
import {
  makeStreamingTimelineFixture,
  makeThreadFixture,
  makeThreadProjectionFixture,
} from "../test-fixtures";
import {
  agentControlledBrowserCloseConfirmation,
  reconcileHeldWorktreeSetup,
  ENVIRONMENT_RECONNECT_WARNING_GRACE_MS,
  getAntigravitySendBlockReason,
  resolveBackgroundDraftWorkspaceOptions,
  resolveComposerInteractionMode,
  restorePlanFollowUpComposer,
  composerProviderCandidates,
  resolveComposerProviderSelection,
  resolveProactiveTurnDiffAction,
  resolveDraftHeroState,
  resolveWorktreeSetupProgress,
  isPaintOnlyThreadTimeline,
  peekHeldThreadTimeline,
  peekRememberedThreadTimeline,
  rememberReadyThreadTimeline,
  resetHeldThreadTimeline,
  resolveThreadSwitchTimeline,
  threadKeysShareEnvironment,
  timelineHasEphemeralPreviewUrls,
  scheduleEnvironmentReconnectWarning,
  codexArtifactTemplatePromptToAppend,
  shouldDockDraftHeroForSubmission,
  shouldReleaseTimelineAnchor,
  shouldRefocusComposerOnWindowFocus,
  shouldOpenProactivePullRequest,
  shouldRetargetThreadPullRequestPanel,
  shouldOpenProactiveTurnDiff,
  shouldRenderPreviewMiniPlayer,
  MAX_HIDDEN_MOUNTED_TERMINAL_THREADS,
  branchMismatchKey,
  buildExpiredTerminalContextToastCopy,
  createLocalDispatchSnapshot,
  APP_MONITOR_TASK_PREFIX,
  deriveCommittedServerUserMessageIds,
  projectVisibleUserItems,
  handedOffPreviewUrlById,
  previewUrlsToHandOff,
  hasCompactableConversation,
  deriveServerAcknowledgedUserMessageIds,
  backgroundLineStopsTurn,
  backgroundWorkDetails,
  backgroundWorkTitle,
  mergeBackgroundTasks,
  resolveBackgroundWorkBannerStops,
  deriveComposerSendState,
  deriveLockedProvider,
  dismissBranchMismatchForSession,
  getStartedThreadModelChangeBlockReason,
  hasEnvironmentReconnectWarningGraceElapsed,
  hasServerAcknowledgedLocalDispatch,
  isBranchMismatchDismissedForSession,
  reconcileMountedTerminalThreadIds,
  resolveDraftPromotionNavigationTarget,
  resolveEffectiveInteractionMode,
  resolveThreadMetadataUpdateForNextTurn,
  resolveSendEnvMode,
  scheduledMessageConfirmation,
  startNewThreadForProject,
  shouldShowBranchMismatchBanner,
  shouldWriteThreadErrorToCurrentServerThread,
  completeQueuedEditSave,
  waitForRevertedMessage,
  prepareRevertedMessageAttachments,
} from "./ChatView.logic";

const environmentId = EnvironmentId.make("environment-local");
const projectId = ProjectId.make("project-1");
const threadId = ThreadId.make("thread-1");
const now = "2026-03-29T00:00:00.000Z";
const helloWorldTemplate: CodexArtifactTemplate = {
  artifactKind: "document",
  displayName: "Hello World",
  skillDirectory: "/Users/test/.codex/skills/artifact-template-hello-world",
  skillName: "artifact-template-hello-world",
};

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return makeThreadFixture({
    id: threadId,
    environmentId,
    projectId,
    title: "Thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

const completedTurn = {
  runId: RunId.make("turn-1"),
  status: "completed" as const,
  requestedAt: now,
  startedAt: "2026-03-29T00:00:01.000Z",
  completedAt: "2026-03-29T00:00:10.000Z",
  assistantMessageId: null,
};

const readySession = {
  status: "completed" as const,
  providerName: "codex",
  providerInstanceId: ProviderInstanceId.make("codex"),
  activeRunId: null,
  lastError: null,
  updatedAt: "2026-03-29T00:00:10.000Z",
};

describe("isOnlySending", () => {
  const sending = {
    phase: "ready" as const,
    isSendBusy: true,
    isCompacting: false,
    runlessWorkStartedAt: null,
  };

  it("tells a message that has not arrived from an agent at work", () => {
    expect(isOnlySending(sending)).toBe(true);
    // Confirmed: the agent has it.
    expect(isOnlySending({ ...sending, isSendBusy: false })).toBe(false);
    // Sent into a running turn: the agent works on, whatever happens to this message.
    expect(isOnlySending({ ...sending, phase: "running" })).toBe(false);
    expect(isOnlySending({ ...sending, runlessWorkStartedAt: "2026-12-24T10:00:00Z" })).toBe(false);
  });
});

describe("deriveTimelineWorking", () => {
  it.each(["preparing", "starting", "queued"] as const)(
    "restores activity from a persisted %s session without a local send",
    (status) => {
      const state = {
        phase: derivePhase({ ...readySession, status }),
        isSendBusy: false,
        isCompacting: false,
        runlessWorkStartedAt: null,
      };
      expect(deriveTimelineWorking(state)).toBe(true);
      expect(deriveTimelineWorking({ ...state, phase: "ready" })).toBe(false);
      expect(
        deriveTimelineWorking({
          ...state,
          phase: derivePhase({ ...readySession, status: "failed" }),
        }),
      ).toBe(false);
    },
  );
});

describe("resolveDraftPromotionNavigationTarget", () => {
  const serverThreadRef = { environmentId, threadId };
  const preparingRun = {
    ...completedTurn,
    status: "preparing" as const,
    startedAt: null,
    completedAt: null,
  };

  it("stays on the draft until the server owns the send", () => {
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef,
        serverThread: makeThread({ latestRun: preparingRun }),
        backgroundSubmissionPending: false,
      }),
    ).toBeNull();
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef,
        serverThread: makeThread(),
        backgroundSubmissionPending: false,
      }),
    ).toBeNull();
  });

  it("promotes a persisted send while its worktree is still preparing", () => {
    const serverThread = makeThread({ latestRun: preparingRun, latestUserMessageAt: now });
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef,
        serverThread,
        backgroundSubmissionPending: false,
      }),
    ).toBe(serverThreadRef);
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef,
        serverThread,
        backgroundSubmissionPending: true,
      }),
    ).toBeNull();
  });

  it("navigates once the run starts or startup stops", () => {
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef,
        serverThread: makeThread({ latestRun: completedTurn }),
        backgroundSubmissionPending: false,
      }),
    ).toBe(serverThreadRef);
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef,
        serverThread: makeThread({
          latestRun: { ...preparingRun, status: "failed" as const },
        }),
        backgroundSubmissionPending: false,
      }),
    ).toBe(serverThreadRef);
  });

  it("defers while a background submission is pending", () => {
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef,
        serverThread: makeThread({ latestRun: completedTurn }),
        backgroundSubmissionPending: true,
      }),
    ).toBeNull();
  });
});

describe("resolveEffectiveInteractionMode", () => {
  it("forces build mode when legacy plan mode is disabled", () => {
    expect(
      resolveEffectiveInteractionMode({
        planModeEnabled: false,
        composerInteractionMode: "plan",
        threadInteractionMode: "plan",
      }),
    ).toBe("default");
  });

  it("uses the saved mode while legacy plan mode is enabled", () => {
    expect(
      resolveEffectiveInteractionMode({
        planModeEnabled: true,
        composerInteractionMode: null,
        threadInteractionMode: "plan",
      }),
    ).toBe("plan");
  });
});

describe("resolveThreadMetadataUpdateForNextTurn", () => {
  const modelSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  };

  it("updates a stale local thread branch to the active checkout", () => {
    expect(
      resolveThreadMetadataUpdateForNextTurn({
        currentModelSelection: modelSelection,
        currentBranch: "feature/thread",
        nextBranch: "feature/checkout",
      }),
    ).toEqual({ branch: "feature/checkout", worktreePath: null });
  });

  it("does not write metadata when the model and branch are unchanged", () => {
    expect(
      resolveThreadMetadataUpdateForNextTurn({
        currentModelSelection: modelSelection,
        nextModelSelection: modelSelection,
        currentBranch: "feature/current",
        nextBranch: "feature/current",
      }),
    ).toBeNull();
  });
});

describe("deriveComposerSendState", () => {
  it("treats expired terminal pills as non-sendable content", () => {
    const state = deriveComposerSendState({
      prompt: "[Terminal 1](t3-context://v1/terminal/ctx-expired)",
      imageCount: 0,
      terminalContexts: [
        {
          id: "ctx-expired",
          threadId,
          terminalId: "default",
          terminalLabel: "Terminal 1",
          lineStart: 4,
          lineEnd: 4,
          text: "",
          createdAt: now,
        },
      ],
    });

    expect(state.trimmedPrompt).toBe("");
    expect(state.sendableTerminalContexts).toEqual([]);
    expect(state.expiredTerminalContextCount).toBe(1);
    expect(state.hasSendableContent).toBe(false);
  });

  it("keeps text sendable while excluding expired terminal pills", () => {
    const state = deriveComposerSendState({
      prompt: `yoo [Terminal 1](t3-context://v1/terminal/ctx-expired) waddup`,
      imageCount: 0,
      terminalContexts: [
        {
          id: "ctx-expired",
          threadId,
          terminalId: "default",
          terminalLabel: "Terminal 1",
          lineStart: 4,
          lineEnd: 4,
          text: "",
          createdAt: now,
        },
      ],
    });

    expect(state.trimmedPrompt).toBe("yoo  waddup");
    expect(state.expiredTerminalContextCount).toBe(1);
    expect(state.hasSendableContent).toBe(true);
  });

  it("treats element contexts as sendable content (no text, no images, no terminals)", () => {
    const state = deriveComposerSendState({
      prompt: "",
      imageCount: 0,
      terminalContexts: [],
      elementContextCount: 1,
    });

    expect(state.trimmedPrompt).toBe("");
    expect(state.expiredTerminalContextCount).toBe(0);
    expect(state.hasSendableContent).toBe(true);
  });

  it("does NOT treat zero element contexts as sendable", () => {
    expect(
      deriveComposerSendState({
        prompt: "",
        imageCount: 0,
        terminalContexts: [],
        elementContextCount: 0,
      }).hasSendableContent,
    ).toBe(false);
  });
});

describe("buildExpiredTerminalContextToastCopy", () => {
  it("formats empty and omission guidance", () => {
    expect(buildExpiredTerminalContextToastCopy(1, "empty")).toEqual({
      title: "Expired terminal context won't be sent",
      description: "Remove it or re-add it to include terminal output.",
    });
    expect(buildExpiredTerminalContextToastCopy(2, "omitted")).toEqual({
      title: "Expired terminal contexts omitted from message",
      description: "Re-add it if you want that terminal output included.",
    });
  });
});

describe("getStartedThreadModelChangeBlockReason", () => {
  const providers = [
    {
      instanceId: ProviderInstanceId.make("codex"),
    },
    {
      instanceId: ProviderInstanceId.make("grok"),
      requiresNewThreadForModelChange: true,
    },
  ];

  it("allows model changes before a provider session has started", () => {
    expect(
      getStartedThreadModelChangeBlockReason({
        providers,
        hasStartedSession: false,
        currentModelSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-build",
        },
        nextModelSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-other",
        },
      }),
    ).toBeNull();
  });

  it("allows unchanged model selections for restricted providers", () => {
    expect(
      getStartedThreadModelChangeBlockReason({
        providers,
        hasStartedSession: true,
        currentModelSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-build",
        },
        nextModelSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-build",
        },
      }),
    ).toBeNull();
  });

  it("blocks started-session model changes for providers that require a new thread", () => {
    expect(
      getStartedThreadModelChangeBlockReason({
        providers,
        hasStartedSession: true,
        currentModelSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-build",
        },
        nextModelSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-other",
        },
      }),
    ).toEqual({
      title: "Start a new chat to change models",
      description:
        "This provider does not allow switching models after a conversation has started.",
    });
  });
});

it("confirms the time the computer saved, not a new time picked after a lost reply", () => {
  vi.useFakeTimers({ now: Date.parse("2027-01-07T14:00:00.000Z"), toFake: ["Date"] });
  const nextRunAt = "2027-01-08T14:00:00.000Z";
  const task = {
    schedule: { type: "once" as const, runAt: nextRunAt },
    enabled: true,
    nextRunAt,
  };
  const saved = scheduledMessageConfirmation(task, nextRunAt, "Workshop", "24-hour");
  expect(saved.type).toBe("success");
  expect(saved.description).toMatch(/^Workshop · tomorrow \d\d:00$/);
  const changed = scheduledMessageConfirmation(task, "2027-01-08T16:00:00Z", "Workshop", "24-hour");
  expect(changed.type).toBe("warning");
  expect(changed.description).toContain(saved.description);
  expect(
    scheduledMessageConfirmation({ ...task, nextRunAt: null }, nextRunAt, "Workshop", "24-hour")
      .type,
  ).toBe("warning");
  vi.useRealTimers();
});

describe("resolveSendEnvMode", () => {
  it("keeps worktree mode only for git repositories", () => {
    expect(resolveSendEnvMode({ requestedEnvMode: "worktree", isGitRepo: true })).toBe("worktree");
    expect(resolveSendEnvMode({ requestedEnvMode: "worktree", isGitRepo: false })).toBe("local");
  });
});

describe("branchMismatchKey", () => {
  it("builds a key from thread id and both branches", () => {
    expect(branchMismatchKey("thread-1", { threadBranch: "feat/a", currentBranch: "feat/b" })).toBe(
      "thread-1:feat/a:feat/b",
    );
  });

  it("returns null without a thread or mismatch", () => {
    expect(branchMismatchKey(null, { threadBranch: "a", currentBranch: "b" })).toBeNull();
    expect(branchMismatchKey("thread-1", null)).toBeNull();
  });
});

describe("shouldShowBranchMismatchBanner", () => {
  const base = {
    hasMismatch: true,
    isDismissed: false,
    composerHasContent: false,
    wasShownForCurrentMismatch: false,
  };

  it("stays hidden during passive browsing (even though the composer autofocuses)", () => {
    expect(shouldShowBranchMismatchBanner(base)).toBe(false);
  });

  it("shows once the composer has draft content", () => {
    expect(shouldShowBranchMismatchBanner({ ...base, composerHasContent: true })).toBe(true);
  });

  it("stays mounted after the draft clears once shown for the current mismatch", () => {
    expect(shouldShowBranchMismatchBanner({ ...base, wasShownForCurrentMismatch: true })).toBe(
      true,
    );
  });

  it("never shows when dismissed or without a mismatch", () => {
    expect(
      shouldShowBranchMismatchBanner({ ...base, composerHasContent: true, isDismissed: true }),
    ).toBe(false);
    expect(
      shouldShowBranchMismatchBanner({ ...base, composerHasContent: true, hasMismatch: false }),
    ).toBe(false);
  });
});

describe("shouldShowPlanFollowUpPrompt", () => {
  const base = {
    pendingUserInputCount: 0,
    interactionMode: "plan" as const,
    latestTurnSettled: true,
    hasActionableProposedPlan: true,
    hasComposerAttachments: false,
  };

  it("shows plan actions for a settled actionable plan without attachments", () => {
    expect(shouldShowPlanFollowUpPrompt(base)).toBe(true);
  });

  it("hides plan actions while the composer has staged attachments", () => {
    expect(shouldShowPlanFollowUpPrompt({ ...base, hasComposerAttachments: true })).toBe(false);
  });

  it("preserves the existing plan follow-up gates", () => {
    expect(shouldShowPlanFollowUpPrompt({ ...base, pendingUserInputCount: 1 })).toBe(false);
    expect(shouldShowPlanFollowUpPrompt({ ...base, interactionMode: "default" })).toBe(false);
    expect(shouldShowPlanFollowUpPrompt({ ...base, latestTurnSettled: false })).toBe(false);
    expect(shouldShowPlanFollowUpPrompt({ ...base, hasActionableProposedPlan: false })).toBe(false);
  });
});

describe("session branch mismatch dismissal", () => {
  it("tracks dismissed keys and treats other keys as active", () => {
    expect(isBranchMismatchDismissedForSession("t1:a:b")).toBe(false);
    dismissBranchMismatchForSession("t1:a:b");
    expect(isBranchMismatchDismissedForSession("t1:a:b")).toBe(true);
    expect(isBranchMismatchDismissedForSession("t1:a:c")).toBe(false);
    expect(isBranchMismatchDismissedForSession(null)).toBe(false);
  });
});

describe("reconcileMountedTerminalThreadIds", () => {
  it("keeps open threads and makes the active thread most recent", () => {
    expect(
      reconcileMountedTerminalThreadIds({
        currentThreadIds: ["thread-a", "thread-b", "thread-c"],
        openThreadIds: ["thread-a", "thread-b", "thread-c"],
        activeThreadId: "thread-a",
        activeThreadTerminalOpen: true,
        maxHiddenThreadCount: 2,
      }),
    ).toEqual(["thread-b", "thread-c", "thread-a"]);
  });

  it("drops closed threads and enforces the hidden mounted cap", () => {
    const ids = Array.from(
      { length: MAX_HIDDEN_MOUNTED_TERMINAL_THREADS + 2 },
      (_, index) => `thread-${index}`,
    );
    expect(
      reconcileMountedTerminalThreadIds({
        currentThreadIds: ids,
        openThreadIds: ids.slice(1),
        activeThreadId: null,
        activeThreadTerminalOpen: false,
      }),
    ).toEqual(ids.slice(-MAX_HIDDEN_MOUNTED_TERMINAL_THREADS));
  });
});

describe("shouldWriteThreadErrorToCurrentServerThread", () => {
  it("requires the environment, route thread, and target thread to match", () => {
    const routeThreadRef = { environmentId, threadId };

    expect(
      shouldWriteThreadErrorToCurrentServerThread({
        serverThread: { environmentId, id: threadId },
        routeThreadRef,
        targetThreadId: threadId,
      }),
    ).toBe(true);
    expect(
      shouldWriteThreadErrorToCurrentServerThread({
        serverThread: null,
        routeThreadRef,
        targetThreadId: threadId,
      }),
    ).toBe(false);
  });
});

describe("startNewThreadForProject", () => {
  it("starts a thread through the supplied shared handler for the active project", () => {
    const calls: Array<{ environmentId: EnvironmentId; projectId: ProjectId }> = [];
    const projectRef = { environmentId, projectId };

    expect(
      startNewThreadForProject(projectRef, (nextProjectRef) => {
        calls.push(nextProjectRef);
        return Promise.resolve();
      }),
    ).toBe(true);
    expect(calls).toEqual([projectRef]);
  });

  it("does nothing when the active project is unavailable", () => {
    let called = false;

    expect(
      startNewThreadForProject(null, () => {
        called = true;
        return Promise.resolve();
      }),
    ).toBe(false);
    expect(called).toBe(false);
  });
});

describe("hasServerAcknowledgedLocalDispatch", () => {
  it("acknowledges a steer when a newer steer is already the latest message", () => {
    const messageId = MessageId.make("local-steer");
    const newerSteerId = MessageId.make("remote-steer");
    const input = {
      localDispatch: createLocalDispatchSnapshot(makeThread(), { messageId }),
      phase: "running" as const,
      latestRun: null,
      latestUserMessageId: newerSteerId,
      serverUserItems: [{ messageId }, { messageId: newerSteerId }],
      runtime: null,
      hasPendingApproval: false,
      hasPendingUserInput: false,
      threadError: null,
    };

    expect(hasServerAcknowledgedLocalDispatch(input)).toBe(true);
    expect(hasServerAcknowledgedLocalDispatch({ ...input, serverUserItems: [] })).toBe(false);
  });

  it("only the submitted message can acknowledge a send before its RPC returns", () => {
    const messageId = MessageId.make("mine");
    const input = {
      localDispatch: createLocalDispatchSnapshot(makeThread(), { messageId }),
      phase: "connecting" as const,
      latestRun: null,
      runtime: null,
      hasPendingApproval: true,
      hasPendingUserInput: false,
      threadError: null,
    };
    expect(
      hasServerAcknowledgedLocalDispatch({
        ...input,
        latestUserMessageId: MessageId.make("other"),
      }),
    ).toBe(false);
    expect(hasServerAcknowledgedLocalDispatch({ ...input, latestUserMessageId: messageId })).toBe(
      true,
    );
  });

  it("lets a send go once the server took it and the chat list names its run", () => {
    const messageId = MessageId.make("mine");
    const localDispatch = createLocalDispatchSnapshot(makeThread({ latestRun: completedTurn }), {
      messageId,
    });
    const acknowledged = (accepted: boolean, runId: string) =>
      hasServerAcknowledgedLocalDispatch({
        localDispatch: accepted ? { ...localDispatch, accepted: true } : localDispatch,
        phase: "ready",
        latestRun: { ...completedTurn, runId: RunId.make(runId) },
        runtime: null,
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      });
    expect(acknowledged(true, completedTurn.runId)).toBe(false);
    expect(acknowledged(true, "turn-2")).toBe(true);
    // Before the server took it, another run says nothing about this message.
    expect(acknowledged(false, "turn-2")).toBe(false);
  });

  it("does not acknowledge unchanged server state", () => {
    const localDispatch = createLocalDispatchSnapshot(
      makeThread({ latestRun: completedTurn, runtime: readySession }),
    );

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "ready",
        latestRun: completedTurn,
        runtime: readySession,
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(false);
  });

  it("acknowledges a settled newer background turn", () => {
    const localDispatch = createLocalDispatchSnapshot(
      makeThread({ latestRun: completedTurn, runtime: readySession }),
      { submissionIntent: "background" },
    );
    const newerTurn = {
      ...completedTurn,
      runId: RunId.make("turn-2"),
      requestedAt: "2026-03-29T00:01:00.000Z",
      startedAt: "2026-03-29T00:01:01.000Z",
      completedAt: "2026-03-29T00:01:30.000Z",
    };

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "ready",
        latestRun: newerTurn,
        runtime: { ...readySession, updatedAt: newerTurn.completedAt },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });

  it("holds a first send while the thread shell still reports a preparing run", () => {
    // The draft had no run. The server thread's shell shows the new run before
    // the detail projection behind `phase` loads.
    const localDispatch = createLocalDispatchSnapshot(makeThread());
    const preparingRun = {
      ...completedTurn,
      status: "preparing" as const,
      startedAt: null,
      completedAt: null,
    };

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "disconnected",
        latestRun: preparingRun,
        runtime: { ...readySession, status: "preparing", activeRunId: preparingRun.runId },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(false);
  });

  it("waits for the matching running turn before acknowledging", () => {
    const localDispatch = createLocalDispatchSnapshot(
      makeThread({ latestRun: completedTurn, runtime: readySession }),
    );
    const runningTurn = {
      ...completedTurn,
      runId: RunId.make("turn-2"),
      status: "running" as const,
      requestedAt: "2026-03-29T00:01:00.000Z",
      startedAt: "2026-03-29T00:01:01.000Z",
      completedAt: null,
    };

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestRun: runningTurn,
        runtime: {
          ...readySession,
          status: "running",
          activeRunId: RunId.make("turn-other"),
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(false);
    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestRun: runningTurn,
        runtime: {
          ...readySession,
          status: "running",
          activeRunId: runningTurn.runId,
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });

  it("acknowledges a steering message projected onto the current running run", () => {
    const runningRun = {
      ...completedTurn,
      status: "running" as const,
      completedAt: null,
    };
    const runningRuntime = {
      ...readySession,
      status: "running" as const,
      activeRunId: runningRun.runId,
    };
    const localDispatch = createLocalDispatchSnapshot(
      makeThread({ latestRun: runningRun, runtime: runningRuntime }),
      { latestUserMessageId: MessageId.make("message-before-steer") },
    );

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestRun: runningRun,
        latestUserMessageId: MessageId.make("message-steer"),
        runtime: runningRuntime,
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });

  it("acknowledges pending user interaction and errors immediately", () => {
    const localDispatch = createLocalDispatchSnapshot(makeThread());
    const common = {
      localDispatch,
      phase: "ready" as const,
      latestRun: null,
      runtime: null,
      hasPendingApproval: false,
      hasPendingUserInput: false,
      threadError: null,
    };

    expect(hasServerAcknowledgedLocalDispatch({ ...common, hasPendingApproval: true })).toBe(true);
    expect(hasServerAcknowledgedLocalDispatch({ ...common, hasPendingUserInput: true })).toBe(true);
    expect(hasServerAcknowledgedLocalDispatch({ ...common, threadError: "failed" })).toBe(true);
  });
});

describe("deriveCommittedServerUserMessageIds", () => {
  it("tracks only committed user turn items, not assistant rows or projection-only messages", () => {
    const turnStartId = MessageId.make("message-turn-start");
    const steerId = MessageId.make("message-steer");
    const assistantId = MessageId.make("message-assistant");
    const committedAt = DateTime.makeUnsafe("2026-06-26T17:50:15.180Z");
    const runId = RunId.make("run:thread:thread-1:ordinal:1");
    const visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("turn-item:message-turn-start"),
        item: {
          id: TurnItemId.make("turn-item:message-turn-start"),
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: committedAt,
          completedAt: committedAt,
          updatedAt: committedAt,
          createdBy: "user",
          creationSource: "web",
          type: "user_message",
          messageId: turnStartId,
          inputIntent: "turn_start",
          text: "start",
          attachments: [],
        },
      },
      {
        position: 1,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("turn-item:message-assistant"),
        item: {
          id: TurnItemId.make("turn-item:message-assistant"),
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "completed",
          title: null,
          startedAt: committedAt,
          completedAt: committedAt,
          updatedAt: committedAt,
          type: "assistant_message",
          messageId: assistantId,
          text: "working",
          streaming: false,
        },
      },
      {
        position: 2,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("turn-item:message-steer"),
        item: {
          id: TurnItemId.make("turn-item:message-steer"),
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          status: "completed",
          title: null,
          startedAt: committedAt,
          completedAt: committedAt,
          updatedAt: committedAt,
          createdBy: "user",
          creationSource: "web",
          type: "user_message",
          messageId: steerId,
          inputIntent: "steer",
          text: "continue",
          attachments: [],
        },
      },
    ];

    expect(deriveCommittedServerUserMessageIds(visibleTurnItems)).toEqual(
      new Set([turnStartId, steerId]),
    );
  });

  it("keeps the prompt list through a tool append and coalesced output, but sees a new prompt", () => {
    const { visibleTurnItems, threadId } = makeStreamingTimelineFixture("Checking");
    const fixture = makeThreadProjectionFixture();
    const before = {
      ...fixture,
      thread: { ...fixture.thread, id: threadId },
      visibleTurnItems,
      turnItems: visibleTurnItems.map((row) => row.item),
    };
    const tool = visibleTurnItems[1]!.item;
    const user = visibleTurnItems[0]!.item;
    if (tool.type !== "command_execution" || user.type !== "user_message")
      throw new Error("Expected tool and prompt");
    const initial = projectVisibleUserItems(before, null);
    const apply = (projection: typeof fixture, payload: typeof tool | typeof user) =>
      applyOrchestrationV2ProjectionEvent(projection, {
        type: "turn-item.updated",
        id: "update",
        threadId,
        payload,
        occurredAt: projection.updatedAt,
      } as OrchestrationV2DomainEvent)!;
    const added = { ...tool, id: TurnItemId.make("added"), ordinal: 10 };
    const streaming = apply(apply(before, added), { ...added, output: "More" });
    const after = projectVisibleUserItems(streaming, initial);
    expect(after.items).toBe(initial.items);
    // Rendering skipped both the append and an unrelated earlier edit.
    const edited = apply(streaming, { ...user, text: "Changed" });
    expect(projectVisibleUserItems(edited, initial).items[0]?.text).toBe("Changed");
    const prompt = {
      ...user,
      id: TurnItemId.make("prompt"),
      messageId: MessageId.make("prompt"),
      ordinal: 11,
    };
    const sent = projectVisibleUserItems(apply(streaming, prompt), after);
    expect(sent.items.at(-1)).toBe(prompt);
    expect(sent.messageCount).toBe(3);
  });

  it("keeps user items stable through assistant chunks and refreshes them after user changes", () => {
    const { visibleTurnItems } = makeStreamingTimelineFixture("Reviewing.");
    const initial = projectVisibleUserItems({ visibleTurnItems }, null);
    const assistantIndex = visibleTurnItems.length - 1;
    const assistant = visibleTurnItems[assistantIndex]!;
    if (assistant.item.type !== "assistant_message") throw new Error("Expected assistant item");
    const streamed = replaceVisibleTurnItem(visibleTurnItems, assistantIndex, {
      ...assistant,
      item: { ...assistant.item, text: "Reviewing. Still going." },
    });
    const afterChunk = projectVisibleUserItems({ visibleTurnItems: streamed }, initial);
    expect(afterChunk.items).toBe(initial.items);
    expect(afterChunk.messageCount).toBe(2);

    const user = streamed[0]!;
    if (user.item.type !== "user_message") throw new Error("Expected user item");
    const updated = replaceVisibleTurnItem(streamed, 0, {
      ...user,
      item: { ...user.item, text: "Review the logs" },
    });
    const afterEdit = projectVisibleUserItems({ visibleTurnItems: updated }, afterChunk);
    expect(afterEdit.items[0]?.text).toBe("Review the logs");
    expect(afterEdit.messageCount).toBe(2);
    const older = { ...user, item: { ...user.item, messageId: MessageId.make("older") } };
    const afterPaging = projectVisibleUserItems(
      { visibleTurnItems: [older, ...updated] },
      afterEdit,
    );
    expect(afterPaging.items[0]).toBe(older.item);
    expect(afterPaging.messageCount).toBe(3);
  });
});

describe("hasCompactableConversation", () => {
  const at = DateTime.makeUnsafe("2026-10-26T08:00:00.000Z");
  const runId = RunId.make("run:thread:thread-1:ordinal:1");
  const itemBase = (id: string, ordinal: number) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  });
  const userMessage = (text: string): OrchestrationV2ProjectedTurnItem => ({
    position: 0,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: TurnItemId.make("turn-item:user"),
    item: {
      ...itemBase("turn-item:user", 1),
      createdBy: "user",
      creationSource: "web",
      type: "user_message",
      messageId: MessageId.make("message-user"),
      inputIntent: "turn_start",
      text,
      attachments: [],
    },
  });
  const assistantMessage: OrchestrationV2ProjectedTurnItem = {
    position: 1,
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: TurnItemId.make("turn-item:assistant"),
    item: {
      ...itemBase("turn-item:assistant", 2),
      type: "assistant_message",
      messageId: MessageId.make("message-assistant"),
      text: "done",
      streaming: false,
    },
  };

  it("counts a user message beyond the loaded page", () => {
    expect(
      hasCompactableConversation({
        visibleTurnItems: [assistantMessage],
        hasMoreHistory: true,
        latestUserMessageAt: "2026-10-26T08:00:00.000Z",
      }),
    ).toBe(true);
  });

  it("stays unavailable when the thread never had a user message", () => {
    expect(
      hasCompactableConversation({
        visibleTurnItems: [assistantMessage],
        hasMoreHistory: true,
        latestUserMessageAt: null,
      }),
    ).toBe(false);
  });

  it("does not count a lone /compact on a fully loaded thread", () => {
    expect(
      hasCompactableConversation({
        visibleTurnItems: [userMessage("/compact"), assistantMessage],
        hasMoreHistory: false,
        latestUserMessageAt: "2026-10-26T08:00:00.000Z",
      }),
    ).toBe(false);
  });
});

describe("deriveServerAcknowledgedUserMessageIds", () => {
  const at = DateTime.makeUnsafe("2026-06-26T17:50:15.180Z");
  const runId = RunId.make("run:thread:thread-1:ordinal:1");

  function projectedUserMessage(
    messageId: MessageId,
    inputIntent: "turn_start" | "steer",
  ): OrchestrationV2ProjectedTurnItem {
    const id = TurnItemId.make(`turn-item:${messageId}`);
    return {
      position: inputIntent === "steer" ? 1 : 0,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: id,
      item: {
        id,
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: inputIntent === "steer" ? 2 : 1,
        status: "completed",
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        createdBy: "user",
        creationSource: "web",
        type: "user_message",
        messageId,
        inputIntent,
        text: inputIntent,
        attachments: [],
      },
    };
  }

  it("keeps a steered message until its user turn item is in the visible timeline", () => {
    const triggerId = MessageId.make("message-turn-start");
    const steerId = MessageId.make("message-steer");
    const echoed = deriveServerAcknowledgedUserMessageIds({
      visibleTurnItems: [projectedUserMessage(triggerId, "turn_start")],
      runs: [{ status: "running", userMessageId: triggerId }],
      messages: [
        { id: triggerId, role: "user" },
        { id: steerId, role: "user" },
      ],
    });

    // message.updated arrived before turn-item.updated. The optimistic row
    // has to stay until the timeline can replace it.
    expect(echoed.has(steerId)).toBe(false);
    expect(echoed.has(triggerId)).toBe(true);

    const replaced = deriveServerAcknowledgedUserMessageIds({
      visibleTurnItems: [
        projectedUserMessage(triggerId, "turn_start"),
        projectedUserMessage(steerId, "steer"),
      ],
      runs: [{ status: "running", userMessageId: triggerId }],
      messages: [
        { id: triggerId, role: "user" },
        { id: steerId, role: "user" },
      ],
    });
    expect(replaced.has(steerId)).toBe(true);
  });

  it.each([
    "running",
    "completed",
    "interrupted",
    "failed",
    "preparing",
    "starting",
    "waiting",
  ] as const)("does not retire a %s run's input from the message echo alone", (status) => {
    const messageId = MessageId.make("message-open");
    expect(
      deriveServerAcknowledgedUserMessageIds({
        visibleTurnItems: [],
        runs: [{ id: runId, ordinal: 1, status, userMessageId: messageId }],
        messages: [{ id: messageId, role: "user" }],
      }).has(messageId),
    ).toBe(false);
  });

  it("retires a turn's message once its own items pushed it above the loaded window", () => {
    const messageId = MessageId.make("message-long-turn");
    const reply = {
      ...projectedUserMessage(MessageId.make("unused"), "turn_start"),
      item: {
        ...projectedUserMessage(MessageId.make("unused"), "turn_start").item,
        type: "assistant_message",
      },
    } as unknown as OrchestrationV2ProjectedTurnItem;
    expect(
      deriveServerAcknowledgedUserMessageIds({
        visibleTurnItems: [reply],
        runs: [{ id: runId, ordinal: 1, status: "completed", userMessageId: messageId }],
        messages: [],
      }).has(messageId),
    ).toBe(true);
  });

  it("retires the message of a run older than every loaded run", () => {
    const olderId = MessageId.make("message-older-run");
    const newerId = MessageId.make("message-newer-run");
    const olderRunId = RunId.make("run:thread:thread-1:ordinal:0");
    const ids = deriveServerAcknowledgedUserMessageIds({
      visibleTurnItems: [projectedUserMessage(newerId, "turn_start")],
      runs: [
        { id: olderRunId, ordinal: 0, status: "completed", userMessageId: olderId },
        { id: runId, ordinal: 1, status: "running", userMessageId: newerId },
      ],
      messages: [],
    });
    expect(ids.has(olderId)).toBe(true);
    expect(ids.has(newerId)).toBe(true);
  });

  it.each(["queued", "cancelled", "rolled_back"] as const)(
    "retires the initiating input when its run is %s",
    (status) => {
      const messageId = MessageId.make(`message-${status}`);
      expect(
        deriveServerAcknowledgedUserMessageIds({
          visibleTurnItems: [],
          runs: [{ status, userMessageId: messageId }],
          messages: [],
        }).has(messageId),
      ).toBe(true);
    },
  );
});

it("moves Stop to the background line while an open turn only waits for its own work", () => {
  const command = { taskId: "command" };
  const held = { taskId: "child", held: { runId: "run", since: "2026-12-22T00:00:00.000Z" } };
  const stops = (
    waitingOnBackgroundWork: boolean,
    tasks: Parameters<typeof backgroundLineStopsTurn>[0]["tasks"],
  ) => backgroundLineStopsTurn({ waitingOnBackgroundWork, tasks });
  expect(stops(true, [command, held])).toBe(true);
  expect(stops(false, [command])).toBe(false);
  // Without a line that can stop anything, the composer keeps its Stop.
  expect(stops(true, [])).toBe(false);
  expect(stops(true, [held])).toBe(false);
});

it("counts a running child once when its turn card is outside the loaded history", () => {
  const child = { kind: "subagent", taskId: "node:review", childThreadId: threadId } as const;
  const shell = { ...child, taskId: "turn-item:review", finishedSiblingCount: 3 };
  const sibling = { ...child, taskId: "node:tests", childThreadId: ThreadId.make("tests") };
  const native = { kind: "subagent", taskId: "native" } as const;
  const updated = { ...native, description: "Checking the build" };
  const tasks = mergeBackgroundTasks([child, sibling, native], [shell, updated]);
  expect([...tasks.values()]).toEqual([shell, sibling, updated]);
  expect(tasks.get(shell.taskId)).toBe(shell);
});

it("names a paused subagent once, keeping its reset time beside the chat link", () => {
  const task = {
    taskId: "audit",
    kind: "subagent" as const,
    description: "Audit",
    usageLimitPause: { resetAt: "2026-10-27T22:00:00.000Z", planName: "Audit" },
  };
  const options = { formatClockTime: () => "18:00" };
  const linked = presentPendingBackgroundWork([{ ...task, childThreadId: threadId }], options)!;
  expect(backgroundWorkTitle(linked)).toEqual({
    title: "Paused · Audit limit · resumes 18:00",
    titleTail: null,
  });
  const unlinked = presentPendingBackgroundWork([task], options)!;
  expect(backgroundWorkTitle(unlinked).title).toBe(unlinked.title);
  const running = presentPendingBackgroundWork(
    [{ ...task, childThreadId: threadId, usageLimitPause: undefined }],
    { leadWorking: true },
  )!;
  expect(backgroundWorkTitle(running)).toEqual({ title: "Subagent", titleTail: " running" });
});

it("names the monitor in the title only once and keeps its stop beside it", () => {
  const first = { taskId: "app-monitor:first", label: "Tests" };
  const latest = { taskId: "app-monitor:latest", label: "Build" };
  const tasks = [first, latest];
  expect(backgroundWorkDetails(tasks, latest.taskId, true)).toEqual([
    { item: latest, label: null },
    { item: first, label: "Tests" },
  ]);
  expect(backgroundWorkDetails(tasks, latest.taskId, false)).toEqual([
    { item: first, label: "Tests" },
  ]);
  expect(backgroundWorkDetails(tasks, null, true).map(({ label }) => label)).toEqual([
    "Tests",
    "Build",
  ]);
});

describe("pictures of a message just sent", () => {
  it("keeps each picture its own when an earlier one was restored with the draft", () => {
    const picture = (id: string, previewUrl: string) =>
      ({ type: "image", id, name: id, mimeType: "image/png", sizeBytes: 1, previewUrl }) as const;
    const message = {
      role: "user",
      attachments: [picture("restored", "data:image/png;base64,AA"), picture("new", "blob:new")],
    } as unknown as ChatMessage;

    const urls = previewUrlsToHandOff(message);
    expect(urls).toHaveLength(2);
    expect(handedOffPreviewUrlById(message.attachments!, urls)).toEqual(
      new Map([["new", "blob:new"]]),
    );
  });
});

describe("resolveBackgroundWorkBannerStops", () => {
  it("has no running-work stop when only held messages remain", () => {
    expect(
      resolveBackgroundWorkBannerStops({
        isWorking: false,
        items: [{ taskId: "held-send", childThreadId: "child", held: { runId: "queued" } }],
      }),
    ).toEqual({ titleRowMonitorId: null, showBannerStop: false });
  });

  it("keeps a lone app monitor's stop on the title row while the agent is working", () => {
    expect(
      resolveBackgroundWorkBannerStops({
        isWorking: true,
        items: [{ taskId: `${APP_MONITOR_TASK_PREFIX}build` }],
      }),
    ).toEqual({ titleRowMonitorId: "build", showBannerStop: false });
  });

  it("hides the banner stop during a turn so it cannot interrupt the agent", () => {
    expect(
      resolveBackgroundWorkBannerStops({
        isWorking: true,
        items: [
          { taskId: `${APP_MONITOR_TASK_PREFIX}build` },
          { taskId: `${APP_MONITOR_TASK_PREFIX}ci` },
        ],
      }),
    ).toEqual({ titleRowMonitorId: null, showBannerStop: false });
    expect(
      resolveBackgroundWorkBannerStops({
        isWorking: true,
        items: [{ taskId: "dev-server" }],
      }),
    ).toEqual({ titleRowMonitorId: null, showBannerStop: false });
    expect(
      resolveBackgroundWorkBannerStops({
        isWorking: true,
        items: [{ taskId: `${APP_MONITOR_TASK_PREFIX}build`, childThreadId: "child" }],
      }),
    ).toEqual({ titleRowMonitorId: null, showBannerStop: false });
  });

  it("keeps one banner stop after the turn settles", () => {
    expect(
      resolveBackgroundWorkBannerStops({
        isWorking: false,
        items: [{ taskId: `${APP_MONITOR_TASK_PREFIX}build` }],
      }),
    ).toEqual({ titleRowMonitorId: null, showBannerStop: true });
  });
});

describe("agent browser close confirmation", () => {
  const surfaces = [
    { id: "browser:one", kind: "preview", resourceId: "tab-1" },
    { id: "browser:two", kind: "preview", resourceId: "tab-2" },
    { id: "diff", kind: "diff" },
  ] satisfies RightPanelSurface[];

  it("only warns for browsers under active agent control", () => {
    expect(
      agentControlledBrowserCloseConfirmation(surfaces, {
        "tab-1": { controller: "none" },
        "tab-2": { controller: "human" },
      }),
    ).toBeNull();

    expect(
      agentControlledBrowserCloseConfirmation([surfaces[0]!], {
        "tab-1": { controller: "agent" },
      }),
    ).toBe(
      [
        "Close browser while the agent is using it?",
        "The agent is actively controlling this browser. Closing it may interrupt the current browser action.",
      ].join("\n"),
    );
  });

  it("counts every agent-controlled browser in a bulk close", () => {
    expect(
      agentControlledBrowserCloseConfirmation(surfaces, {
        "tab-1": { controller: "agent" },
        "tab-2": { controller: "agent" },
      }),
    ).toContain("Close 2 browsers");
  });
});

describe("floating browser preview", () => {
  it("only hides the duplicate while the same browser is rendered in the panel", () => {
    expect(shouldRenderPreviewMiniPlayer(null, null)).toBe(false);
    expect(
      shouldRenderPreviewMiniPlayer(
        { kind: "browser", tabId: "tab-1" },
        {
          id: "browser:one",
          kind: "preview",
          resourceId: "tab-1",
        },
      ),
    ).toBe(false);
    expect(
      shouldRenderPreviewMiniPlayer(
        { kind: "browser", tabId: "tab-1" },
        {
          id: "browser:two",
          kind: "preview",
          resourceId: "tab-2",
        },
      ),
    ).toBe(true);
    expect(
      shouldRenderPreviewMiniPlayer(
        { kind: "browser", tabId: "tab-1" },
        { id: "diff", kind: "diff" },
      ),
    ).toBe(true);
  });
});

describe("proactive panels", () => {
  it("opens an existing pull request on entry and follows newly observed links", () => {
    expect(shouldOpenProactivePullRequest(undefined, "project:repo:42")).toBe(true);
    expect(shouldOpenProactivePullRequest(null, "project:repo:42")).toBe(true);
    expect(shouldOpenProactivePullRequest("project:repo:42", "project:repo:42")).toBe(false);
    expect(shouldOpenProactivePullRequest("project:repo:42", null)).toBe(false);
  });

  it("opens a completed diff on entry or when the observed running turn settles", () => {
    const turnId = RunId.make("turn-1");
    expect(
      shouldOpenProactiveTurnDiff({
        previousRunningTurnId: undefined,
        runningTurnId: null,
        settledTurnId: turnId,
        turnCompleted: true,
      }),
    ).toBe(true);
    expect(
      shouldOpenProactiveTurnDiff({
        previousRunningTurnId: turnId,
        runningTurnId: null,
        settledTurnId: turnId,
        turnCompleted: true,
      }),
    ).toBe(true);
    expect(
      shouldOpenProactiveTurnDiff({
        previousRunningTurnId: turnId,
        runningTurnId: RunId.make("turn-2"),
        settledTurnId: turnId,
        turnCompleted: true,
      }),
    ).toBe(false);
    expect(
      shouldOpenProactiveTurnDiff({
        previousRunningTurnId: turnId,
        runningTurnId: null,
        settledTurnId: turnId,
        turnCompleted: false,
      }),
    ).toBe(false);
  });
});

describe("artifact template composer insertion", () => {
  it("does not insert an already-present prompt", () => {
    const prompt = "Create a document using this $artifact-template-hello-world about…";

    expect(codexArtifactTemplatePromptToAppend(prompt, helloWorldTemplate)).toBeNull();
  });
});

describe("draft hero submission transition", () => {
  it("does not dock the composer before a background submission", () => {
    expect(
      shouldDockDraftHeroForSubmission({
        isDraftHeroState: true,
        activeThreadKey: "environment-local:thread-1",
        submissionIntent: "background",
      }),
    ).toBe(false);
  });

  it("leaves the hero layout while a worktree setup card is on the timeline", () => {
    expect(
      resolveDraftHeroState({
        isLocalDraftThread: true,
        hasTimelineEntries: false,
        isWorking: false,
        draftHeroDockRequested: false,
        backgroundSubmissionPending: false,
        hasWorktreeSetupCard: true,
      }),
    ).toBe(false);
    // A background submission normally pins the hero, but never over the card.
    expect(
      resolveDraftHeroState({
        isLocalDraftThread: true,
        hasTimelineEntries: false,
        isWorking: false,
        draftHeroDockRequested: false,
        backgroundSubmissionPending: true,
        hasWorktreeSetupCard: true,
      }),
    ).toBe(false);
  });

  it("keeps the composer in the hero layout until navigation after server promotion", () => {
    expect(
      resolveDraftHeroState({
        isLocalDraftThread: false,
        hasTimelineEntries: true,
        isWorking: true,
        draftHeroDockRequested: false,
        backgroundSubmissionPending: true,
      }),
    ).toBe(true);
  });

  it("does not auto-navigate a background submission after server promotion", () => {
    expect(
      resolveDraftPromotionNavigationTarget({
        serverThreadRef: { environmentId, threadId },
        serverThread: makeThread({ latestRun: completedTurn }),
        backgroundSubmissionPending: true,
      }),
    ).toBeNull();
  });
});

describe("resolveThreadSwitchTimeline", () => {
  afterEach(() => {
    resetHeldThreadTimeline();
  });

  const held = { threadKey: "env-1:thread-a", entries: ["a1", "a2"] };

  it("keeps the previous thread's entries while the next thread is loading", () => {
    expect(
      resolveThreadSwitchTimeline({
        loading: true,
        activeThreadKey: "env-1:thread-b",
        nextEntries: [],
        lastReady: held,
      }),
    ).toEqual({ entries: ["a1", "a2"], displayThreadKey: "env-1:thread-a" });
  });

  it("waits for its own entries in a view that never showed another thread", () => {
    expect(
      resolveThreadSwitchTimeline({
        loading: true,
        mountedForActive: true,
        activeThreadKey: "env-1:thread-b",
        nextEntries: [],
        lastReady: held,
      }),
    ).toEqual({ entries: [], displayThreadKey: "env-1:thread-b" });
  });

  it("shows the new thread once its detail is ready", () => {
    expect(
      resolveThreadSwitchTimeline({
        loading: false,
        activeThreadKey: "env-1:thread-b",
        nextEntries: ["b1"],
        lastReady: held,
      }),
    ).toEqual({ entries: ["b1"], displayThreadKey: "env-1:thread-b" });
  });

  it("does not invent a timeline on the first open of a thread", () => {
    expect(
      resolveThreadSwitchTimeline({
        loading: true,
        activeThreadKey: "env-1:thread-a",
        nextEntries: [],
        lastReady: null,
      }),
    ).toEqual({ entries: [], displayThreadKey: "env-1:thread-a" });
  });

  it("keeps the held thread workspace cwd with the snapshot", () => {
    rememberReadyThreadTimeline({
      ...held,
      markdownCwd: "/repo/a",
      workspaceRoot: "/repo/a",
    });
    expect(peekHeldThreadTimeline<string[]>()).toEqual({
      ...held,
      markdownCwd: "/repo/a",
      workspaceRoot: "/repo/a",
    });
  });

  it("survives a ChatView remount by remembering the last ready timeline", () => {
    rememberReadyThreadTimeline(held);
    expect(peekHeldThreadTimeline<string[]>()).toEqual(held);
    expect(
      resolveThreadSwitchTimeline({
        loading: true,
        activeThreadKey: "env-1:thread-b",
        nextEntries: [],
      }),
    ).toEqual({ entries: ["a1", "a2"], displayThreadKey: "env-1:thread-a" });
  });

  it("paints a remembered destination instead of the last-viewed thread", () => {
    rememberReadyThreadTimeline(held);
    rememberReadyThreadTimeline({ threadKey: "env-1:thread-b", entries: ["b1", "b2"] });
    expect(peekRememberedThreadTimeline<string[]>("env-1:thread-a")).toEqual(["a1", "a2"]);
    expect(
      resolveThreadSwitchTimeline({
        loading: true,
        activeThreadKey: "env-1:thread-a",
        nextEntries: [],
      }),
    ).toEqual({ entries: ["a1", "a2"], displayThreadKey: "env-1:thread-a" });
  });

  it("prefers live entries over a remembered snapshot", () => {
    rememberReadyThreadTimeline({ threadKey: "env-1:thread-b", entries: ["stale-b"] });
    expect(
      resolveThreadSwitchTimeline({
        loading: false,
        activeThreadKey: "env-1:thread-b",
        nextEntries: ["fresh-b"],
      }),
    ).toEqual({ entries: ["fresh-b"], displayThreadKey: "env-1:thread-b" });
  });

  it("does not keep a remembered snapshot on a resolved empty thread", () => {
    rememberReadyThreadTimeline(held);
    expect(
      resolveThreadSwitchTimeline({
        loading: false,
        activeThreadKey: "env-1:thread-a",
        nextEntries: [],
      }),
    ).toEqual({ entries: [], displayThreadKey: "env-1:thread-a" });
  });

  it("does not hold another environment's timeline across a jump", () => {
    expect(threadKeysShareEnvironment("env-1:thread-a", "env-2:thread-b")).toBe(false);
    expect(
      resolveThreadSwitchTimeline({
        loading: true,
        activeThreadKey: "env-2:thread-b",
        nextEntries: [],
        lastReady: held,
      }),
    ).toEqual({ entries: [], displayThreadKey: "env-2:thread-b" });
  });

  it("treats a foreign held timeline as paint-only", () => {
    expect(isPaintOnlyThreadTimeline("env-1:thread-a", "env-1:thread-b")).toBe(true);
    expect(isPaintOnlyThreadTimeline("env-1:thread-b", "env-1:thread-b")).toBe(false);
  });

  it("does not remember a timeline that still has handoff blob previews", () => {
    expect(
      timelineHasEphemeralPreviewUrls([
        {
          kind: "message",
          message: {
            id: MessageId.make("preview-message"),
            role: "user",
            text: "Preview",
            runId: null,
            streaming: false,
            createdAt: "2026-09-10T12:00:00.000Z",
            updatedAt: "2026-09-10T12:00:00.000Z",
            attachments: [
              {
                type: "image",
                id: "preview",
                name: "preview.png",
                mimeType: "image/png",
                sizeBytes: 1,
                previewUrl: "blob:handoff",
              },
            ],
          },
        },
      ]),
    ).toBe(true);
    expect(
      timelineHasEphemeralPreviewUrls([
        {
          kind: "message",
          message: {
            id: MessageId.make("preview-message"),
            role: "user",
            text: "Preview",
            runId: null,
            streaming: false,
            createdAt: "2026-09-10T12:00:00.000Z",
            updatedAt: "2026-09-10T12:00:00.000Z",
            attachments: [
              {
                type: "image",
                id: "preview",
                name: "preview.png",
                mimeType: "image/png",
                sizeBytes: 1,
                previewUrl: "https://cdn.example/a.png",
              },
            ],
          },
        },
      ]),
    ).toBe(false);
  });
});

describe("shouldReleaseTimelineAnchor", () => {
  const activeTurnId = RunId.make("active-turn");
  const anchorMessageId = MessageId.make("anchored-message");
  const activeToolEntry = {
    id: "tool-entry",
    kind: "work" as const,
    createdAt: now,
    entry: {
      id: "active-tool",
      createdAt: now,
      runId: activeTurnId,
      label: "Run command",
      tone: "tool" as const,
      command: "git status",
    },
  };

  it("returns to the end as soon as a follow-up appears, before its run starts", () => {
    const { visibleTurnItems, historyRunId } = makeStreamingTimelineFixture();
    const history = visibleTurnItems.filter((row) => row.item.runId === historyRunId);
    const prompt = {
      id: anchorMessageId,
      role: "user" as const,
      text: "Review these changes",
      runId: null,
      streaming: false,
      createdAt: now,
      updatedAt: now,
    };
    const project = (items: typeof history, message: ChatMessage) =>
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: items,
        optimisticMessages: [message],
      });
    const input = {
      anchorMessageId,
      liveFollowEnabled: true,
      runningTurnId: null,
      timelineEntries: project(history, prompt),
    };

    expect(shouldReleaseTimelineAnchor(input)).toBe(true);
    expect(shouldReleaseTimelineAnchor({ ...input, liveFollowEnabled: false })).toBe(false);
    expect(
      shouldReleaseTimelineAnchor({
        ...input,
        timelineEntries: project(history, { ...prompt, inputIntent: "queued_turn" }),
      }),
    ).toBe(false);
    expect(shouldReleaseTimelineAnchor({ ...input, timelineEntries: project([], prompt) })).toBe(
      false,
    );
  });

  it("releases the send anchor for tool activity in the active turn", () => {
    expect(
      shouldReleaseTimelineAnchor({
        anchorMessageId,
        liveFollowEnabled: true,
        runningTurnId: activeTurnId,
        timelineEntries: [activeToolEntry],
      }),
    ).toBe(true);
  });

  it("keeps the anchor while the user reads history", () => {
    expect(
      shouldReleaseTimelineAnchor({
        anchorMessageId,
        liveFollowEnabled: false,
        runningTurnId: activeTurnId,
        timelineEntries: [activeToolEntry],
      }),
    ).toBe(false);
  });

  it("ignores tool activity from earlier turns", () => {
    expect(
      shouldReleaseTimelineAnchor({
        anchorMessageId,
        liveFollowEnabled: true,
        runningTurnId: activeTurnId,
        timelineEntries: [
          {
            ...activeToolEntry,
            entry: {
              ...activeToolEntry.entry,
              runId: RunId.make("previous-turn"),
            },
          },
        ],
      }),
    ).toBe(false);
  });

  it("ignores thinking and error rows without tool activity", () => {
    expect(
      shouldReleaseTimelineAnchor({
        anchorMessageId,
        liveFollowEnabled: true,
        runningTurnId: activeTurnId,
        timelineEntries: [
          {
            ...activeToolEntry,
            entry: {
              id: "thinking-entry",
              createdAt: now,
              runId: activeTurnId,
              label: "Thinking",
              tone: "thinking",
            },
          },
          {
            ...activeToolEntry,
            id: "error-entry",
            entry: {
              id: "error-entry",
              createdAt: now,
              runId: activeTurnId,
              label: "Provider error",
              tone: "error",
            },
          },
        ],
      }),
    ).toBe(false);
  });

  it("ignores tools without an anchor or running turn", () => {
    const input = {
      anchorMessageId,
      liveFollowEnabled: true,
      runningTurnId: activeTurnId,
      timelineEntries: [activeToolEntry],
    };

    expect(shouldReleaseTimelineAnchor({ ...input, anchorMessageId: null })).toBe(false);
    expect(shouldReleaseTimelineAnchor({ ...input, runningTurnId: null })).toBe(false);
  });
});

describe("environment reconnect warning grace", () => {
  afterEach(() => vi.useRealTimers());

  it("shows a persistent reconnect after the grace period", () => {
    vi.useFakeTimers();
    const showWarning = vi.fn();

    scheduleEnvironmentReconnectWarning(showWarning);
    vi.advanceTimersByTime(ENVIRONMENT_RECONNECT_WARNING_GRACE_MS - 1);
    expect(showWarning).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(showWarning).toHaveBeenCalledOnce();
  });

  it("cancels the warning when the connection recovers during the grace period", () => {
    vi.useFakeTimers();
    const showWarning = vi.fn();

    const cancel = scheduleEnvironmentReconnectWarning(showWarning);
    cancel();
    vi.advanceTimersByTime(ENVIRONMENT_RECONNECT_WARNING_GRACE_MS);

    expect(showWarning).not.toHaveBeenCalled();
  });

  it("does not reuse elapsed grace from another environment", () => {
    const anotherEnvironmentId = EnvironmentId.make("environment-remote");

    expect(hasEnvironmentReconnectWarningGraceElapsed(environmentId, environmentId)).toBe(true);
    expect(hasEnvironmentReconnectWarningGraceElapsed(anotherEnvironmentId, environmentId)).toBe(
      false,
    );
  });
});

describe("resolveComposerProviderSelection", () => {
  const catalogModels: ServerProvider["models"] = [
    { slug: "gemini-pro", name: "Gemini Pro", isCustom: false, capabilities: null },
  ];

  function entry(driver: string, instanceId = driver, overrides: Partial<ServerProvider> = {}) {
    return deriveProviderInstanceEntries([
      {
        driver: ProviderDriverKind.make(driver),
        instanceId: ProviderInstanceId.make(instanceId),
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        version: null,
        checkedAt: now,
        models: [],
        slashCommands: [],
        skills: [],
        ...overrides,
      },
    ])[0]!;
  }

  function importedThread(instanceId: ProviderInstanceId) {
    return makeThread({
      modelSelection: { instanceId, model: "default" },
      itemCount: 1,
    });
  }

  it("lets a saved chat replace a deleted account without showing the old session as its pick", () => {
    const removed = ProviderInstanceId.make("acpRegistry_removed");
    const previous = entry("acpRegistry", "acpRegistry_other", { models: catalogModels });
    const selection = resolveComposerProviderSelection({
      entries: [previous],
      candidateInstanceIds: [removed, previous.instanceId],
      savedInstanceId: removed,
      lockedProvider: null,
      lockedInstanceId: previous.instanceId,
    });
    expect(selection.selectedProviderEntry).toBeUndefined();
    expect(selection.unavailableProviderInstanceId).toBe(removed);
    expect(selection.canReplaceMissingRoute).toBe(true);
  });

  it("does not show another account for a saved chat whose own cannot be used now", () => {
    const own = entry("claudeAgent", "claudeAgent_own", { availability: "unavailable" });
    const other = entry("codex", "codex");
    const selection = resolveComposerProviderSelection({
      entries: [own, other],
      candidateInstanceIds: [own.instanceId, other.instanceId],
      savedInstanceId: own.instanceId,
      lockedProvider: null,
      lockedInstanceId: null,
    });
    expect(selection.selectedProviderEntry?.instanceId).not.toBe(other.instanceId);
  });

  it("starts a first chat on a ready agent while the first one in the list is still unchecked", () => {
    // Only Claude is installed. Right after a start, Codex waits for its check at the top.
    const unchecked = entry("codex", "codex", {
      installed: false,
      status: "warning",
      auth: { status: "unknown" },
    });
    const ready = entry("claudeAgent");
    const select = (entries: ReadonlyArray<ReturnType<typeof entry>>, picked?: typeof ready) =>
      resolveComposerProviderSelection({
        entries,
        candidateInstanceIds: [picked?.instanceId, NO_PROVIDER_MODEL_SELECTION.instanceId],
        lockedProvider: null,
        lockedInstanceId: null,
      }).selectedProviderEntry?.instanceId;

    expect(select([unchecked, ready])).toBe(ready.instanceId);
    // Someone who picked Codex keeps it, and with nothing ready it still waits for its check.
    expect(select([unchecked, ready], unchecked)).toBe(unchecked.instanceId);
    expect(select([unchecked])).toBe(unchecked.instanceId);
  });

  it("shows the model a chat switched to, not the provider session still idling", () => {
    // Real case: the chat ran Opus on Max 2, then Gemini 4 Neon on Google Ultra was picked.
    // The Claude session stays open (idle pin, keep-warm) until the next send hands off.
    const claude = entry("claudeAgent", "claudeAgent_work");
    const google = entry("antigravity", "antigravity");
    const entries = [claude, google];
    const driverOf = (id: ProviderInstanceId) =>
      entries.find((candidate) => candidate.instanceId === id)?.driverKind;
    const candidates = composerProviderCandidates({
      picked: null,
      runtime: claude.instanceId,
      chosen: google.instanceId,
      projectDefault: claude.instanceId,
      switchesByHandoff: true,
      driverOf,
    });
    const selection = resolveComposerProviderSelection({
      entries,
      candidateInstanceIds: candidates,
      lockedProvider: null,
      lockedInstanceId: claude.instanceId,
    });
    expect(selection.selectedProviderEntry?.instanceId).toBe("antigravity");
    // Without handoff the open session still decides.
    expect(
      composerProviderCandidates({
        picked: null,
        runtime: claude.instanceId,
        chosen: google.instanceId,
        projectDefault: null,
        switchesByHandoff: false,
        driverOf,
      })[1],
    ).toBe("claudeAgent_work");
    // Another account of the same provider (balancing) keeps naming the account it runs on.
    expect(
      composerProviderCandidates({
        picked: null,
        runtime: claude.instanceId,
        chosen: ProviderInstanceId.make("claudeAgent"),
        projectDefault: null,
        switchesByHandoff: true,
        driverOf: (id) => (String(id).startsWith("claude") ? claude.driverKind : undefined),
      })[1],
    ).toBe("claudeAgent_work");
  });

  it.each([false, true])(
    "preserves a disabled thread's configured registry pet with another ACP available: %s",
    (hasAvailableAcp) => {
      const disabled = entry("acpRegistry", "disabled-kimi", {
        enabled: false,
        availability: "unavailable",
      });
      const available = entry("acpRegistry", "available-mistral");
      const selection = resolveComposerProviderSelection({
        entries: hasAvailableAcp ? [disabled, available] : [disabled],
        candidateInstanceIds: [disabled.instanceId],
        lockedProvider: disabled.driverKind,
        lockedInstanceId: disabled.instanceId,
      });
      const instances = {
        [disabled.instanceId]: { enabled: false, config: { source: "registry", agentId: "kimi" } },
        [available.instanceId]: {
          enabled: true,
          config: { source: "registry", agentId: "mistral-vibe" },
        },
      };
      expect(selection.selectedProviderEntry?.instanceId).toBe(
        hasAvailableAcp ? available.instanceId : undefined,
      );
      expect(selection.requestedInstanceId).toBe(disabled.instanceId);
      const driver = selection.selectedProviderEntry?.driverKind ?? selection.requestedDriverKind;
      const agentId = harnessMascotAgentId(
        driver,
        instances[selection.requestedInstanceId!]?.config,
      );
      expect(harnessMascotForDriver(driver, agentId)?.name).toBe("Kimi");
    },
  );

  it.each([
    ["claudeAgent", "claude_work"],
    ["codex", "codex_work"],
    ["ollama", "local_models"],
  ])("keeps imported %s history selectable through its custom instance", (driver, instanceId) => {
    const importedEntry = entry(driver, instanceId);
    const entries = [entry(driver === "codex" ? "claudeAgent" : "codex"), importedEntry];
    const thread = importedThread(importedEntry.instanceId);
    const lockedProvider = deriveLockedProvider({
      thread,
      selectedProvider: entries[0]!.instanceId,
      threadProvider: thread.modelSelection.instanceId,
      providers: entries.map((entry) => entry.snapshot),
    });

    expect(thread.runtime).toBeNull();
    expect(lockedProvider).toBe(driver);
    expect(
      resolveComposerProviderSelection({
        entries,
        candidateInstanceIds: [thread.modelSelection.instanceId],
        lockedProvider,
        lockedInstanceId: thread.modelSelection.instanceId,
      }).selectedProviderEntry?.instanceId,
    ).toBe(importedEntry.instanceId);
  });

  it("keeps the session driver authoritative over instance and draft selections", () => {
    const selected = entry("claudeAgent", "claude_work");
    const sessionEntry = entry("ollama", "local_models");
    const thread = importedThread(selected.instanceId);

    expect(
      deriveLockedProvider({
        thread: {
          ...thread,
          runtime: {
            ...readySession,
            providerName: sessionEntry.driverKind,
            providerInstanceId: sessionEntry.instanceId,
          },
        },
        selectedProvider: selected.instanceId,
        threadProvider: thread.modelSelection.instanceId,
        providers: [selected.snapshot, sessionEntry.snapshot],
      }),
    ).toBe(sessionEntry.driverKind);
  });

  it.each(["missing", "disabled"] as const)(
    "does not move imported history to another driver when its instance is %s",
    (state) => {
      const imported = entry("claudeAgent", "claude_work", { enabled: false });
      const other = entry("codex");
      const entries = state === "missing" ? [other] : [other, imported];
      const thread = importedThread(imported.instanceId);
      const lockedProvider = deriveLockedProvider({
        thread,
        selectedProvider: other.instanceId,
        threadProvider: thread.modelSelection.instanceId,
        providers: entries.map((entry) => entry.snapshot),
      });

      expect(lockedProvider).not.toBeNull();
      expect(
        resolveComposerProviderSelection({
          entries,
          candidateInstanceIds: [other.instanceId, imported.instanceId],
          lockedProvider,
          lockedInstanceId: imported.instanceId,
        }).selectedProviderEntry,
      ).toBeUndefined();
    },
  );

  it("leaves a new draft free to select a different driver", () => {
    const original = entry("claudeAgent", "claude_work");
    const selected = entry("codex", "codex_work");
    expect(
      deriveLockedProvider({
        thread: makeThread({
          modelSelection: { instanceId: original.instanceId, model: "default" },
        }),
        selectedProvider: selected.instanceId,
        threadProvider: original.instanceId,
        providers: [original.snapshot, selected.snapshot],
      }),
    ).toBeNull();
  });

  it("uses the custom instance's capability instead of the default instance", () => {
    const defaultEntry = entry("antigravity", "antigravity", {
      showInteractionModeToggle: true,
    });
    const customEntry = entry("antigravity", "google_work", {
      showInteractionModeToggle: false,
    });
    const selection = resolveComposerProviderSelection({
      entries: [defaultEntry, customEntry],
      candidateInstanceIds: [customEntry.instanceId],
      lockedProvider: null,
      lockedInstanceId: null,
    });

    expect(selection.selectedProviderEntry?.instanceId).toBe(customEntry.instanceId);
    expect(
      resolveComposerInteractionMode({
        provider: selection.selectedProviderEntry?.snapshot,
        planModeEnabled: true,
        interactionMode: "plan",
      }),
    ).toEqual({ enabled: false, interactionMode: "default" });
  });

  it("uses the fallback provider's plan capability after the draft's instance is disabled", () => {
    const disabledEntry = entry("antigravity", "antigravity", {
      enabled: false,
      showInteractionModeToggle: false,
    });
    const fallbackEntry = entry("codex");
    const selection = resolveComposerProviderSelection({
      entries: [disabledEntry, fallbackEntry],
      candidateInstanceIds: [disabledEntry.instanceId],
      lockedProvider: null,
      lockedInstanceId: null,
    });

    expect(selection.selectedProviderEntry?.instanceId).toBe(fallbackEntry.instanceId);
    expect(
      resolveComposerInteractionMode({
        provider: selection.selectedProviderEntry?.snapshot,
        planModeEnabled: true,
        interactionMode: "plan",
      }),
    ).toEqual({ enabled: true, interactionMode: "plan" });
  });

  it("keeps a signed-out selection instead of silently switching providers", () => {
    const signedOutEntry = entry("antigravity", "google_work", {
      status: "error",
      auth: { status: "unauthenticated" },
      models: catalogModels,
    });
    const selection = resolveComposerProviderSelection({
      entries: [entry("codex"), signedOutEntry],
      candidateInstanceIds: [signedOutEntry.instanceId],
      lockedProvider: null,
      lockedInstanceId: null,
    });

    expect(selection.selectedProviderEntry?.instanceId).toBe(signedOutEntry.instanceId);
    expect(
      getAntigravitySendBlockReason(selection.selectedProviderEntry?.snapshot, "gemini-pro"),
    ).toBe("Sign in to Antigravity in provider settings before sending.");
  });

  it("blocks sends until the selected Antigravity profile is installed", () => {
    const provider = entry("antigravity", "google_work", {
      installed: false,
      models: catalogModels,
    }).snapshot;

    expect(getAntigravitySendBlockReason(provider, "gemini-pro")).toBe(
      "Install Antigravity in provider settings before sending.",
    );
  });

  it("lets Antigravity check saved credentials when resuming after a restart", () => {
    const provider = entry("antigravity", "google_work", {
      status: "warning",
      auth: { status: "unknown" },
      models: [],
    }).snapshot;

    expect(getAntigravitySendBlockReason(provider, "gemini-pro")).toBeNull();
    expect(getAntigravitySendBlockReason(provider, ANTIGRAVITY_DEFAULT_MODEL)).toBeNull();
    expect(
      getAntigravitySendBlockReason({ ...provider, models: catalogModels }, "gemini-pro"),
    ).toBeNull();
    expect(getAntigravitySendBlockReason(provider, "")).toBe(
      "Choose an Antigravity model before sending.",
    );
  });

  it("blocks saved model sends until Antigravity loads its account catalog", () => {
    expect(getAntigravitySendBlockReason(entry("antigravity").snapshot, "gemini-pro")).toBe(
      "Refresh Antigravity models in provider settings before sending.",
    );
  });

  it("blocks an empty Antigravity selection after the catalog has loaded", () => {
    const provider = entry("antigravity", "google_work", { models: catalogModels }).snapshot;

    expect(getAntigravitySendBlockReason(provider, "")).toBe(
      "Choose an Antigravity model before sending.",
    );
  });

  it("blocks a saved model that a ready catalog no longer lists", () => {
    const provider = entry("antigravity", "google_work", {
      status: "ready",
      models: catalogModels,
    }).snapshot;

    expect(getAntigravitySendBlockReason(provider, "saved-model-not-in-current-catalog")).toBe(
      "That Antigravity model is no longer available. Choose another model.",
    );
    expect(getAntigravitySendBlockReason(provider, "gemini-pro")).toBeNull();
  });

  it("allows a saved native model to retry after a provider error without changing it", () => {
    const provider = entry("antigravity", "google_work", {
      status: "error",
      models: catalogModels,
    }).snapshot;

    expect(
      getAntigravitySendBlockReason(provider, "saved-model-not-in-current-catalog"),
    ).toBeNull();
  });

  it("keeps existing send behavior for other providers", () => {
    const provider = entry("codex", "codex", {
      installed: false,
      auth: { status: "unknown" },
      models: [],
    }).snapshot;

    expect(getAntigravitySendBlockReason(provider, "gpt-model")).toBeNull();
  });

  it("does not continue an existing Antigravity thread in another profile after deletion", () => {
    const missingInstanceId = ProviderInstanceId.make("google_work");
    const selection = resolveComposerProviderSelection({
      entries: [entry("antigravity")],
      candidateInstanceIds: [missingInstanceId],
      lockedProvider: ProviderDriverKind.make("antigravity"),
      lockedInstanceId: missingInstanceId,
    });

    expect(selection.selectedProviderEntry).toBeUndefined();
    expect(selection.unavailableProviderInstanceId).toBe(missingInstanceId);
  });

  it("does not treat the empty draft placeholder as a provider setup target", () => {
    const selection = resolveComposerProviderSelection({
      entries: [entry("antigravity", "antigravity", { enabled: false })],
      candidateInstanceIds: [NO_PROVIDER_MODEL_SELECTION.instanceId],
      lockedProvider: null,
      lockedInstanceId: null,
    });

    expect(selection.selectedProviderEntry).toBeUndefined();
    expect(selection.unavailableProviderInstanceId).toBeUndefined();
  });

  it("keeps the session's continuation group when another instance was selected", () => {
    const sessionEntry = entry("antigravity", "google_work", {
      enabled: false,
      continuation: { groupKey: "work-profile" },
    });
    const anotherEntry = entry("antigravity", "google_personal", {
      continuation: { groupKey: "personal-profile" },
    });
    const selection = resolveComposerProviderSelection({
      entries: [sessionEntry, anotherEntry],
      candidateInstanceIds: [anotherEntry.instanceId, sessionEntry.instanceId],
      lockedProvider: ProviderDriverKind.make("antigravity"),
      lockedInstanceId: sessionEntry.instanceId,
    });

    expect(selection.selectedProviderEntry).toBeUndefined();
  });
});

describe("resolveComposerInteractionMode", () => {
  it("resets a restored plan draft when the selected instance does not support plan mode", () => {
    expect(
      resolveComposerInteractionMode({
        planModeEnabled: true,
        provider: { showInteractionModeToggle: false },
        interactionMode: "plan",
      }),
    ).toEqual({ enabled: false, interactionMode: "default" });
  });

  it("keeps legacy plan behavior for providers that omit the capability", () => {
    expect(
      resolveComposerInteractionMode({
        planModeEnabled: true,
        provider: {},
        interactionMode: "plan",
      }),
    ).toEqual({ enabled: true, interactionMode: "plan" });
  });

  it("resets a restored plan draft when the beta setting is off", () => {
    expect(
      resolveComposerInteractionMode({
        planModeEnabled: false,
        provider: { showInteractionModeToggle: true },
        interactionMode: "plan",
      }),
    ).toEqual({ enabled: false, interactionMode: "default" });
  });

  it("disables plan mode until the selected provider is available", () => {
    expect(
      resolveComposerInteractionMode({
        planModeEnabled: true,
        provider: null,
        interactionMode: "plan",
      }),
    ).toEqual({ enabled: false, interactionMode: "default" });
  });
});

describe("resolveBackgroundDraftWorkspaceOptions", () => {
  it("keeps New worktree selected without reusing the launched worktree", () => {
    expect(
      resolveBackgroundDraftWorkspaceOptions({
        envMode: "worktree",
        branch: "main",
        startFromOrigin: true,
      }),
    ).toEqual({
      envMode: "worktree",
      branch: "main",
      worktreePath: null,
      startFromOrigin: true,
    });
  });
});

describe("proactive completed diff guard", () => {
  it.each([
    { files: 0, additions: 0, deletions: 0, action: "ignore" },
    { files: 1, additions: 1, deletions: 0, action: "ignore" },
    { files: 2, additions: 12, deletions: 12, action: "ignore" },
    { files: 1, additions: 25, deletions: 24, action: "ignore" },
    { files: 1, additions: 25, deletions: 25, action: "open" },
    { files: 1, additions: 0, deletions: 50, action: "open" },
    { files: 3, additions: 1, deletions: 0, action: "open" },
  ])(
    "uses change size for automatic diffs: $files files, +$additions/-$deletions",
    ({ files, additions, deletions, action }) => {
      const changedCheckpoint = {
        status: "ready",
        files: Array.from({ length: files }, (_, index) => ({
          path: `src/app-${index}.ts`,
          kind: "modified" as const,
          additions,
          deletions,
        })),
      } satisfies Pick<TurnDiffSummary, "status" | "files">;

      expect(
        resolveProactiveTurnDiffAction({
          checkpoint: changedCheckpoint,
          isGitRepo: true,
          activeSurfaceKind: null,
        }),
      ).toBe(action);
    },
  );

  it("waits for definitive checkpoint and repository state", () => {
    const missingCheckpoint = {
      status: "missing",
      files: [],
    } satisfies Pick<TurnDiffSummary, "status" | "files">;
    const changedCheckpoint = {
      status: "ready",
      files: [{ path: "src/app.ts", kind: "modified", additions: 1, deletions: 0 }],
    } satisfies Pick<TurnDiffSummary, "status" | "files">;

    expect(
      resolveProactiveTurnDiffAction({
        checkpoint: undefined,
        isGitRepo: true,
        activeSurfaceKind: null,
      }),
    ).toBe("defer");
    expect(
      resolveProactiveTurnDiffAction({
        checkpoint: missingCheckpoint,
        isGitRepo: true,
        activeSurfaceKind: null,
      }),
    ).toBe("defer");
    expect(
      resolveProactiveTurnDiffAction({
        checkpoint: changedCheckpoint,
        isGitRepo: undefined,
        activeSurfaceKind: null,
      }),
    ).toBe("defer");
  });

  it("keeps an active pull request above a completed turn diff", () => {
    const changedCheckpoint = {
      status: "ready",
      files: [{ path: "src/app.ts", kind: "modified", additions: 1, deletions: 0 }],
    } satisfies Pick<TurnDiffSummary, "status" | "files">;

    expect(
      resolveProactiveTurnDiffAction({
        checkpoint: changedCheckpoint,
        isGitRepo: true,
        activeSurfaceKind: "pull-request",
      }),
    ).toBe("ignore");
  });

  it("leaves an already open diff and its chosen scope alone", () => {
    const largeCheckpoint = {
      status: "ready",
      files: Array.from({ length: 3 }, (_, index) => ({
        path: `src/app-${index}.ts`,
        kind: "modified" as const,
        additions: 20,
        deletions: 0,
      })),
    } satisfies Pick<TurnDiffSummary, "status" | "files">;

    expect(
      resolveProactiveTurnDiffAction({
        checkpoint: largeCheckpoint,
        isGitRepo: true,
        activeSurfaceKind: "diff",
      }),
    ).toBe("ignore");
  });
});

describe("shouldRefocusComposerOnWindowFocus", () => {
  it("preserves a timeline text selection when the window regains focus", () => {
    expect(shouldRefocusComposerOnWindowFocus(element("DIV"), { isCollapsed: false })).toBe(false);
    expect(shouldRefocusComposerOnWindowFocus(element("DIV"), { isCollapsed: true })).toBe(true);
  });

  function element(
    tagName: string,
    options?: { editable?: boolean; role?: string; within?: string },
  ) {
    return {
      tagName,
      isContentEditable: options?.editable ?? false,
      getAttribute: (name: string) => (name === "role" ? (options?.role ?? null) : null),
      closest: (selector: string) =>
        options?.within !== undefined && selector.includes(options.within) ? ({} as Element) : null,
    };
  }

  it("refocuses when nothing or the body holds focus", () => {
    expect(shouldRefocusComposerOnWindowFocus(null)).toBe(true);
    expect(shouldRefocusComposerOnWindowFocus(element("BODY"))).toBe(true);
  });

  it("refocuses away from a plain button, such as a pull request tab", () => {
    expect(shouldRefocusComposerOnWindowFocus(element("BUTTON"))).toBe(true);
  });

  it.each(["A", "BUTTON", "DIV"])(
    "keeps the keyboard on a %s reached by tabbing back into the window",
    (tagName) => {
      expect(
        shouldRefocusComposerOnWindowFocus(element(tagName, { within: ":focus-visible" })),
      ).toBe(false);
    },
  );

  it("leaves other text fields alone", () => {
    expect(shouldRefocusComposerOnWindowFocus(element("INPUT"))).toBe(false);
    expect(shouldRefocusComposerOnWindowFocus(element("TEXTAREA"))).toBe(false);
    expect(shouldRefocusComposerOnWindowFocus(element("DIV", { editable: true }))).toBe(false);
    expect(shouldRefocusComposerOnWindowFocus(element("DIV", { role: "textbox" }))).toBe(false);
  });

  it.each(["IFRAME", "WEBVIEW"])("leaves a focused %s preview alone", (tagName) => {
    expect(shouldRefocusComposerOnWindowFocus(element(tagName))).toBe(false);
  });

  it("leaves a focused terminal alone in the drawer and the right panel", () => {
    expect(
      shouldRefocusComposerOnWindowFocus(element("BUTTON", { within: "data-terminal-owner" })),
    ).toBe(false);
  });

  it("leaves focus inside a dialog or popup alone", () => {
    expect(shouldRefocusComposerOnWindowFocus(element("BUTTON", { within: "dialog" }))).toBe(false);
    expect(shouldRefocusComposerOnWindowFocus(element("BUTTON", { within: "-popup" }))).toBe(false);
  });
});

describe("checkout Git memory", () => {
  it("answers from the last status seen for the same checkout", () => {
    rememberCheckoutIsRepo(environmentId, "/repo/plain-folder", false);
    expect(recallCheckoutIsRepo(environmentId, "/repo/plain-folder")).toBe(false);
    rememberCheckoutIsRepo(environmentId, "/repo/plain-folder", true);
    expect(recallCheckoutIsRepo(environmentId, "/repo/plain-folder")).toBe(true);
  });

  it("does not answer for a checkout it has not seen", () => {
    expect(recallCheckoutIsRepo(environmentId, "/repo/never-opened")).toBeUndefined();
    expect(recallCheckoutIsRepo(environmentId, null)).toBeUndefined();
  });

  it("keeps environments apart", () => {
    rememberCheckoutIsRepo(environmentId, "/repo/shared-path", false);
    expect(
      recallCheckoutIsRepo(EnvironmentId.make("env-other"), "/repo/shared-path"),
    ).toBeUndefined();
  });

  it("does not confuse an environment id containing the separator with a path", () => {
    rememberCheckoutIsRepo(EnvironmentId.make("env"), "a:b", false);
    expect(recallCheckoutIsRepo(EnvironmentId.make("env:a"), "b")).toBeUndefined();
  });
});

describe("threadShellHasStarted", () => {
  it("counts a thread that has a user message but no latest turn", () => {
    expect(
      threadShellHasStarted({ latestRun: null, latestUserMessageAt: now, runtime: null }),
    ).toBe(true);
  });

  it("counts a thread with a live runtime and nothing else", () => {
    expect(
      threadShellHasStarted({
        latestRun: null,
        latestUserMessageAt: null,
        runtime: {
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "starting",
          providerName: "codex",
          activeRunId: null,
          lastError: null,
          updatedAt: now,
        },
      }),
    ).toBe(true);
  });

  it("does not count a thread that never sent anything", () => {
    expect(
      threadShellHasStarted({ latestRun: null, latestUserMessageAt: null, runtime: null }),
    ).toBe(false);
    expect(threadShellHasStarted(null)).toBe(false);
  });
});

it("follows a changed server PR link without replacing an unrelated open panel", () => {
  const previous = {
    projectId: ProjectId.make("project-1"),
    repository: "pingdotgg/t3code",
    number: 42,
    url: "https://github.com/pingdotgg/t3code/pull/42",
  };
  const current = {
    ...previous,
    number: 43,
    url: "https://github.com/pingdotgg/t3code/pull/43",
  };
  const surface = {
    id: "pull-request:previous",
    kind: "pull-request",
    projectId: previous.projectId,
    repository: "PingDotGG/T3Code",
    number: previous.number,
  } satisfies RightPanelSurface;

  expect(shouldRetargetThreadPullRequestPanel(previous, current, surface)).toBe(true);
  expect(shouldRetargetThreadPullRequestPanel(previous, previous, surface)).toBe(false);
  expect(shouldRetargetThreadPullRequestPanel(previous, null, surface)).toBe(false);
  expect(shouldRetargetThreadPullRequestPanel(previous, current, { ...surface, number: 99 })).toBe(
    false,
  );
  expect(
    shouldRetargetThreadPullRequestPanel(previous, current, {
      ...surface,
      projectId: "another-project",
    }),
  ).toBe(false);
});

describe("worktree setup visibility", () => {
  const stage = (
    id: "fetch" | "checkout" | "submodules" | "setup-script" | "agent",
    status: "done" | "running" | "failed" | "pending",
  ) => ({
    id,
    status,
    startedAt: now,
    endedAt: status === "running" || status === "pending" ? null : now,
    percent: null,
    detail: null,
    tail: [],
  });
  const base = {
    threadId,
    phase: "running" as const,
    startedAt: now,
    endedAt: null,
    branch: "feature",
    baseRef: "main",
    worktreePath: null,
    setupScript: null,
    stages: [stage("checkout", "running"), stage("agent", "pending")],
    error: null,
    sequence: 1,
  };
  const settledDone = {
    ...base,
    phase: "done" as const,
    endedAt: now,
    stages: [stage("checkout", "done"), stage("setup-script", "done"), stage("agent", "done")],
  };

  it("keeps setup presentation continuous until the provider handoff", () => {
    const progress = (
      localPreparing: boolean,
      runStatus: NonNullable<Thread["latestRun"]>["status"] | undefined,
      latest: WorktreeSetupSnapshot | null,
      held: WorktreeSetupSnapshot | null = null,
      hasWorktree = true,
    ) =>
      resolveWorktreeSetupProgress({
        threadId,
        localPreparing,
        runStatus,
        hasWorktree,
        latest,
        held,
      });

    // The local send, its durable acknowledgement, and the stream arrive separately.
    expect(progress(true, undefined, null).isPreparingWorktree).toBe(true);
    expect(progress(false, "preparing", null).isPreparingWorktree).toBe(true);
    // A chat without a worktree is preparing for a moment too, and sets none up.
    expect(progress(false, "preparing", null, null, false).isPreparingWorktree).toBe(false);
    expect(progress(false, "preparing", base).snapshot).toBe(base);
    // Releasing the prepared run precedes the tracker marking the agent started.
    expect(progress(false, "starting", base).isPreparingWorktree).toBe(true);
    const handedOff = {
      ...base,
      sequence: 2,
      stages: [stage("setup-script", "running"), stage("agent", "done")],
    };
    expect(progress(false, "starting", handedOff, base)).toEqual({
      snapshot: handedOff,
      isPreparingWorktree: false,
    });
    expect(progress(false, "running", null, handedOff).snapshot).toBe(handedOff);
  });

  it("holds an initially cached snapshot until the route changes", () => {
    const initial = reconcileHeldWorktreeSetup({
      routeThreadKey: "route-a",
      threadId,
      latest: settledDone,
      held: null,
    });
    expect(initial).toEqual({ routeThreadKey: "route-a", snapshot: settledDone });

    const retained = reconcileHeldWorktreeSetup({
      routeThreadKey: "route-a",
      threadId,
      latest: null,
      held: initial,
    });
    expect(retained).toBe(initial);
    expect(
      reconcileHeldWorktreeSetup({
        routeThreadKey: "route-b",
        threadId,
        latest: null,
        held: retained,
      }),
    ).toBeNull();
  });

  it("keeps the newest held snapshot and rejects a previous route's query data", () => {
    const held = { routeThreadKey: "route-a", snapshot: { ...base, sequence: 8 } };
    expect(
      reconcileHeldWorktreeSetup({
        routeThreadKey: "route-a",
        threadId,
        latest: base,
        held,
      }),
    ).toBe(held);

    const other = { ...base, threadId: ThreadId.make("another-thread") };
    expect(
      reconcileHeldWorktreeSetup({
        routeThreadKey: "route-b",
        threadId,
        latest: other,
        held,
      }),
    ).toBeNull();
  });

  it("adopts a newer retry after the retained sequence expires", () => {
    const failed = { ...base, phase: "failed" as const, sequence: 15 };
    const held = { routeThreadKey: "route-a", snapshot: failed };
    const expired = reconcileHeldWorktreeSetup({
      routeThreadKey: "route-a",
      threadId,
      latest: null,
      held,
    });
    expect(expired).toBe(held);

    const retry = { ...base, sequence: 0, startedAt: "2026-03-29T00:00:31.000Z" };
    expect(
      reconcileHeldWorktreeSetup({
        routeThreadKey: "route-a",
        threadId,
        latest: retry,
        held: expired,
      }),
    ).toEqual({ routeThreadKey: "route-a", snapshot: retry });
    expect(
      resolveWorktreeSetupProgress({
        threadId,
        localPreparing: false,
        runStatus: "running",
        hasWorktree: true,
        latest: retry,
        held: failed,
      }).snapshot,
    ).toBe(retry);
  });

  it("uses streamed setup progress immediately without reverting to an older held snapshot", () => {
    const newest = { ...settledDone, sequence: 9 };
    const resolve = (latest: WorktreeSetupSnapshot | null, held: WorktreeSetupSnapshot | null) =>
      resolveWorktreeSetupProgress({
        threadId,
        localPreparing: false,
        runStatus: "running",
        hasWorktree: true,
        latest,
        held,
      });
    expect(resolve(newest, base)).toEqual({ snapshot: newest, isPreparingWorktree: false });
    expect(resolve(base, newest)).toEqual({ snapshot: newest, isPreparingWorktree: false });
    const other = { ...base, threadId: ThreadId.make("another-thread") };
    expect(resolve(other, other)).toEqual({ snapshot: null, isPreparingWorktree: false });
  });

  it.each(["failed", "cancelled"] as const)(
    "does not keep %s setup in the preparing state",
    (phase) => {
      const snapshot = { ...base, phase };
      expect(
        resolveWorktreeSetupProgress({
          threadId,
          localPreparing: false,
          runStatus: "failed",
          hasWorktree: true,
          latest: snapshot,
          held: base,
        }),
      ).toEqual({ snapshot, isPreparingWorktree: false });
    },
  );

  it("reads the settled snapshot back from the thread's activities", () => {
    const activities = [
      { kind: "setup-script.started", payload: {} },
      { kind: "worktree-setup", payload: settledDone },
      { kind: "worktree-setup", payload: { not: "a snapshot" } },
    ];
    expect(findRecordedWorktreeSetup(activities, threadId)).toEqual(settledDone);
    expect(findRecordedWorktreeSetup(activities, ThreadId.make("other"))).toBeNull();
  });

  it("shows a running setup and drops a clean one once the turn started", () => {
    const visible = (snapshot: WorktreeSetupSnapshot | null, turnStarted: boolean) =>
      resolveVisibleWorktreeSetup({
        live: null,
        recorded: snapshot,
        turnStarted,
        followUpSent: false,
      });
    expect(
      resolveVisibleWorktreeSetup({
        live: base,
        recorded: null,
        turnStarted: false,
        followUpSent: false,
      }),
    ).toEqual(base);
    expect(visible(settledDone, false)).toEqual(settledDone);
    expect(visible(settledDone, true)).toBeNull();
    expect(visible(null, true)).toBeNull();
  });

  it("keeps a failed script, a failed setup, and a cancelled setup visible", () => {
    const scriptFailed = {
      ...settledDone,
      stages: [stage("checkout", "done"), stage("setup-script", "failed"), stage("agent", "done")],
    };
    const visible = (snapshot: WorktreeSetupSnapshot, followUpSent = false) =>
      resolveVisibleWorktreeSetup({
        live: null,
        recorded: snapshot,
        turnStarted: true,
        followUpSent,
      });
    expect(visible(scriptFailed)).toEqual(scriptFailed);
    const failed = { ...settledDone, phase: "failed" as const, error: "git exploded" };
    expect(visible(failed)).toEqual(failed);
    const cancelled = { ...settledDone, phase: "cancelled" as const };
    expect(visible(cancelled)).toEqual(cancelled);

    // The setup belongs to the first turn. A follow-up send retires every
    // settled outcome; only a script that is still running stays.
    expect(visible(scriptFailed, true)).toBeNull();
    expect(visible(failed, true)).toBeNull();
    expect(visible(cancelled, true)).toBeNull();
    expect(visible(settledDone, true)).toBeNull();
    const stillRunning = {
      ...base,
      stages: [stage("checkout", "done"), stage("setup-script", "running"), stage("agent", "done")],
    };
    expect(visible(stillRunning, true)).toEqual(stillRunning);
  });

  it("prefers whichever snapshot is newer by sequence", () => {
    const pick = (live: WorktreeSetupSnapshot | null, recorded: WorktreeSetupSnapshot | null) =>
      resolveVisibleWorktreeSetup({ live, recorded, turnStarted: false, followUpSent: false });
    expect(pick({ ...base, sequence: 3 }, { ...settledDone, sequence: 7 })).toEqual({
      ...settledDone,
      sequence: 7,
    });
    expect(pick({ ...settledDone, sequence: 9 }, { ...base, sequence: 1 })).toEqual({
      ...settledDone,
      sequence: 9,
    });
  });
});

describe("restorePlanFollowUpComposer", () => {
  // The draft belongs to the failed follow-up's thread; the refs and cursor belong to whichever
  // thread is on screen.
  it.each([
    {
      name: "puts the follow-up back while its thread is open",
      before: { draft: "", refs: "", cursor: null },
      routeIsCurrent: true,
      after: { draft: "Tighten step 2", refs: "Tighten step 2", cursor: "Tighten step 2" },
    },
    {
      name: "keeps a draft typed while the follow-up was in flight",
      before: { draft: "Next idea", refs: "Next idea", cursor: null },
      routeIsCurrent: true,
      after: { draft: "Next idea", refs: "Next idea", cursor: null },
    },
    {
      name: "leaves another thread's composer alone after navigating away",
      before: { draft: "", refs: "Other thread", cursor: null },
      routeIsCurrent: false,
      after: { draft: "Tighten step 2", refs: "Other thread", cursor: null },
    },
  ])("$name", ({ before, routeIsCurrent, after }) => {
    const composer: { draft: string; refs: string; cursor: string | null } = { ...before };
    restorePlanFollowUpComposer({
      snapshot: {
        prompt: "Tighten step 2",
        terminalContexts: [],
        reviewComments: [],
        previewAnnotations: [],
        threadContexts: [],
      },
      draftHasUserContent: composer.draft.trim().length > 0,
      routeIsCurrent,
      writeComposerRefs: (snapshot) => {
        composer.refs = snapshot.prompt;
      },
      writePrompt: (prompt) => {
        composer.draft = prompt;
      },
      writeTerminalContexts: () => undefined,
      writeReviewComments: () => undefined,
      writePreviewAnnotations: () => undefined,
      writeThreadContexts: () => undefined,
      resetCursor: ({ prompt }) => {
        composer.cursor = prompt;
      },
    });

    expect(composer).toEqual(after);
  });
});

describe("waitForRevertedMessage", () => {
  const threadRef = { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("t") };
  const messageId = MessageId.make("message-2");
  const requestId = CommandId.make("rollback-1");
  const rewind = {
    requestId,
    message: { id: messageId, runId: RunId.make("run-2"), text: "second" },
    afterOrdinal: 1,
    throughOrdinal: 2,
  };
  const accepted = async () => AsyncResult.success({ sequence: 1 });
  const late = vi.fn();

  /** The computer took the message out of the chat. */
  const takeBack = ({ state, projection }: ReturnType<typeof projectionAtom>) =>
    appAtomRegistry.set(state, {
      data: Option.some({
        ...projection,
        runs: [{ id: RunId.make("run-2"), ordinal: 2, status: "rolled_back" }] as never,
      }),
    });

  function projectionAtom() {
    const base = makeThreadProjectionFixture();
    const projection = {
      ...base,
      messages: [
        {
          id: messageId,
          threadId: base.thread.id,
          runId: RunId.make("run-2"),
          nodeId: null,
          role: "user",
          text: "second",
          attachments: [],
          streaming: false,
          createdAt: base.updatedAt,
          updatedAt: base.updatedAt,
        },
      ],
    } as unknown as ReturnType<typeof makeThreadProjectionFixture>;
    const state = Atom.make({ data: Option.some(projection) });
    vi.spyOn(environmentThreadDetails, "stateAtom").mockReturnValue(state as never);
    return { state, projection };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    late.mockClear();
  });

  it("resolves when only the answer was lost and the message is gone", async () => {
    const chat = projectionAtom();
    const waiting = waitForRevertedMessage(
      threadRef,
      rewind,
      async () => {
        takeBack(chat);
        return AsyncResult.failure(Cause.interrupt());
      },
      late,
    );
    await expect(waiting).resolves.toBeUndefined();
    expect(late).not.toHaveBeenCalled();
  });

  it("returns the prompt once when reconnecting skips the rollback events", async () => {
    const { state, projection } = projectionAtom();
    await expect(
      waitForRevertedMessage(
        threadRef,
        rewind,
        async () => AsyncResult.failure(Cause.interrupt()),
        late,
      ),
    ).rejects.toThrow("The connection dropped. Try again.");
    const reconnect = (id: CommandId, runs: typeof projection.runs) =>
      appAtomRegistry.set(state, {
        data: Option.some({
          ...projection,
          thread: { ...projection.thread, rollbackRequestId: id },
          messages: [],
          runs,
        }),
      });
    reconnect(CommandId.make("other"), []);
    reconnect(requestId, [{ id: RunId.make("run-2"), ordinal: 2, status: "completed" }] as never);
    expect(late).not.toHaveBeenCalled();
    reconnect(requestId, []);
    reconnect(requestId, []);
    expect(late).toHaveBeenCalledTimes(1);
  });

  it("does not restore the prompt twice when the snapshot beats the retried receipt", async () => {
    const { state, projection } = projectionAtom();
    const waiting = waitForRevertedMessage(
      threadRef,
      rewind,
      async () => {
        appAtomRegistry.set(state, {
          data: Option.some({
            ...projection,
            thread: { ...projection.thread, rollbackRequestId: requestId },
            runs: [],
            messages: [],
          }),
        });
        return AsyncResult.success({ sequence: 1 });
      },
      late,
    );
    await expect(waiting).resolves.toBeUndefined();
    expect(late).not.toHaveBeenCalled();
  });

  it.each(["live", "snapshot"])(
    "tells when the message goes after the answer was lost, once, also after a second try (%s)",
    async (arrival) => {
      const chat = projectionAtom();
      const lost = async () => AsyncResult.failure(Cause.interrupt());
      const first = vi.fn();
      const secondId = CommandId.make("rollback-2");
      const key = "test:retry";
      const original = backUpRewind(key, rewind);
      await expect(
        waitForRevertedMessage(threadRef, original.pending, lost, first),
      ).rejects.toThrow("The connection dropped. Try again.");
      const retry = backUpRewind(key, { ...rewind, requestId: secondId });
      await expect(
        waitForRevertedMessage(
          threadRef,
          retry.pending,
          async () => AsyncResult.failure(Cause.fail(new Error("The chat is going back already."))),
          late,
        ),
      ).rejects.toThrow("The chat is going back already.");
      const receive = () =>
        arrival === "live"
          ? takeBack(chat)
          : appAtomRegistry.set(chat.state, {
              data: Option.some({
                ...chat.projection,
                thread: { ...chat.projection.thread, rollbackRequestId: requestId },
                runs: [],
                messages: [],
              }),
            });
      receive();
      receive();
      takeRewind(key, secondId);
      expect(first).not.toHaveBeenCalled();
      expect(late).toHaveBeenCalledTimes(1);
    },
  );

  it("tells when the message goes after the wait ran out", async () => {
    vi.useFakeTimers();
    const chat = projectionAtom();
    const waiting = waitForRevertedMessage(threadRef, rewind, accepted, late, 50);
    const settled = expect(waiting).rejects.toThrow("Timed out waiting for the chat to rewind.");
    await vi.advanceTimersByTimeAsync(50);
    await settled;
    vi.useRealTimers();
    takeBack(chat);
    expect(late).toHaveBeenCalledTimes(1);
  });

  it("lets go of a rewind the computer refused", async () => {
    const chat = projectionAtom();
    await expect(
      waitForRevertedMessage(
        threadRef,
        rewind,
        async () => AsyncResult.failure(Cause.fail(new Error("No checkpoint"))),
        late,
      ),
    ).rejects.toThrow("No checkpoint");
    takeBack(chat);
    expect(late).not.toHaveBeenCalled();
  });

  it("rejects with the projected reason when the rollback fails for good", async () => {
    const { state, projection } = projectionAtom();
    const waiting = waitForRevertedMessage(threadRef, rewind, accepted, late);
    await Promise.resolve();
    appAtomRegistry.set(state, {
      data: Option.some({
        ...projection,
        thread: {
          ...projection.thread,
          rollbackFailure: { requestId, message: "The provider could not roll back." },
        },
      }),
    });

    await expect(waiting).rejects.toThrow("The provider could not roll back.");
  });

  it("ignores a failure recorded for an earlier rollback", async () => {
    vi.useFakeTimers();
    const { state, projection } = projectionAtom();
    const waiting = waitForRevertedMessage(threadRef, rewind, accepted, late, 50);
    const settled = expect(waiting).rejects.toThrow("Timed out waiting for the chat to rewind.");
    appAtomRegistry.set(state, {
      data: Option.some({
        ...projection,
        thread: {
          ...projection.thread,
          rollbackFailure: { requestId: CommandId.make("rollback-0"), message: "Old failure." },
        },
      }),
    });
    await vi.advanceTimersByTimeAsync(50);
    await settled;
    vi.useRealTimers();
  });
});

describe("held timeline capacity", () => {
  afterEach(resetHeldThreadTimeline);

  it("keeps the whole timeline without inspecting more entries once it exceeds either budget", () => {
    for (const prefix of [Array<string>(25_000).fill("x"), ["x".repeat(4_000_001)]]) {
      let reads = 0;
      const entries = [
        ...prefix,
        {
          get text() {
            reads++;
            return "last reply";
          },
        },
      ];
      rememberReadyThreadTimeline({ threadKey: "first", entries: ["first"] });
      rememberReadyThreadTimeline({ threadKey: "previous", entries: ["previous"] });
      rememberReadyThreadTimeline({ threadKey: "active", entries });
      expect(peekRememberedThreadTimeline("first")).toBeNull();
      expect(peekRememberedThreadTimeline("previous")).toEqual(["previous"]);
      expect(peekRememberedThreadTimeline("active")).toBe(entries);
      expect(reads).toBe(0);
    }
  });

  it("evicts older timelines by row count while preserving the two most recent", () => {
    for (let index = 0; index < 6; index++) {
      rememberReadyThreadTimeline({
        threadKey: `fixture:${index}`,
        entries: Array(5_000).fill(index),
      });
    }
    expect(peekRememberedThreadTimeline("fixture:0")).toBeNull();
    expect(peekRememberedThreadTimeline("fixture:1")).toHaveLength(5_000);
    expect(peekRememberedThreadTimeline("fixture:5")).toHaveLength(5_000);
    rememberReadyThreadTimeline({ threadKey: "fixture:6", entries: Array(50_000).fill(6) });
    expect(peekRememberedThreadTimeline("fixture:4")).toBeNull();
    expect(peekRememberedThreadTimeline("fixture:5")).toHaveLength(5_000);
    expect(peekRememberedThreadTimeline("fixture:6")).toHaveLength(50_000);
    expect(peekHeldThreadTimeline()?.threadKey).toBe("fixture:6");
  });

  it("recalculates the budget when a remembered timeline grows", () => {
    rememberReadyThreadTimeline({ threadKey: "a", entries: Array(10_000).fill(0) });
    rememberReadyThreadTimeline({ threadKey: "b", entries: Array(10_000).fill(0) });
    rememberReadyThreadTimeline({ threadKey: "c", entries: Array(1_000).fill(0) });
    rememberReadyThreadTimeline({ threadKey: "c", entries: Array(20_000).fill(0) });
    expect(peekRememberedThreadTimeline("a")).toBeNull();
    expect(peekRememberedThreadTimeline("b")).toHaveLength(10_000);
    expect(peekRememberedThreadTimeline("c")).toHaveLength(20_000);
  });

  it("evicts older timelines when character payload exceeds budget even with few entries", () => {
    const heavyPayload = "x".repeat(2_500_000);
    rememberReadyThreadTimeline({
      threadKey: "heavy:a",
      entries: [{ kind: "message", message: { text: heavyPayload } }],
    });
    rememberReadyThreadTimeline({
      threadKey: "heavy:b",
      entries: [{ kind: "message", message: { text: heavyPayload } }],
    });
    rememberReadyThreadTimeline({
      threadKey: "heavy:c",
      entries: [{ kind: "message", message: { text: heavyPayload } }],
    });
    expect(peekRememberedThreadTimeline("heavy:a")).toBeNull();
    expect(peekRememberedThreadTimeline("heavy:b")).toHaveLength(1);
    expect(peekRememberedThreadTimeline("heavy:c")).toHaveLength(1);
  });

  it("prunes stale non-active remembered timelines after the idle TTL", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-06T00:00:00Z"));
      rememberReadyThreadTimeline({ threadKey: "idle:a", entries: ["a1"] });
      vi.advanceTimersByTime(4 * 60_000);
      rememberReadyThreadTimeline({ threadKey: "idle:b", entries: ["b1"] });
      vi.advanceTimersByTime(2 * 60_000);
      rememberReadyThreadTimeline({ threadKey: "idle:c", entries: ["c1"] });
      expect(peekRememberedThreadTimeline("idle:a")).toBeNull();
      expect(peekRememberedThreadTimeline("idle:b")).toEqual(["b1"]);
      expect(peekRememberedThreadTimeline("idle:c")).toEqual(["c1"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("completeQueuedEditSave", () => {
  it("clears promptRef, cursor, edit mode, and focuses when still on the same chat", () => {
    const clearDraft = vi.fn();
    const removeRecovered = vi.fn();
    const clearPromptRef = vi.fn();
    const resetCursor = vi.fn();
    const clearEditing = vi.fn();
    const focusComposer = vi.fn();

    completeQueuedEditSave({
      routeIsCurrent: true,
      clearDraft,
      removeRecovered,
      clearPromptRef,
      resetCursor,
      clearEditing,
      focusComposer,
    });

    expect(clearDraft).toHaveBeenCalledOnce();
    expect(removeRecovered).toHaveBeenCalledOnce();
    expect(clearPromptRef).toHaveBeenCalledOnce();
    expect(resetCursor).toHaveBeenCalledOnce();
    expect(clearEditing).toHaveBeenCalledOnce();
    expect(focusComposer).toHaveBeenCalledOnce();
  });

  it("clears the saved draft without wiping the active chat's promptRef or cursor after switching chats", () => {
    const clearDraft = vi.fn();
    const removeRecovered = vi.fn();
    const clearPromptRef = vi.fn();
    const resetCursor = vi.fn();
    const clearEditing = vi.fn();
    const focusComposer = vi.fn();

    completeQueuedEditSave({
      routeIsCurrent: false,
      clearDraft,
      removeRecovered,
      clearPromptRef,
      resetCursor,
      clearEditing,
      focusComposer,
    });

    expect(clearDraft).toHaveBeenCalledOnce();
    expect(removeRecovered).toHaveBeenCalledOnce();
    expect(clearPromptRef).not.toHaveBeenCalled();
    expect(resetCursor).not.toHaveBeenCalled();
    expect(clearEditing).not.toHaveBeenCalled();
    expect(focusComposer).not.toHaveBeenCalled();
  });
});

describe("threadStatusLineKind", () => {
  const thread = {
    archivedAt: null,
    movedAway: false,
    snoozed: false,
    settled: false,
    wokeVisible: false,
  };

  it("leaves a moved original with its destination link instead of an unarchive action", () => {
    expect(
      threadStatusLineKind({
        ...thread,
        archivedAt: "2026-12-24T21:00:00.000Z",
        movedAway: true,
        settled: true,
      }),
    ).toBeNull();
  });

  it("says a chat is archived before anything else, so it can be brought back from the chat", () => {
    const archivedAt = "2026-12-24T21:00:00.000Z";
    expect(threadStatusLineKind({ ...thread, archivedAt })).toBe("archived");
    expect(threadStatusLineKind({ ...thread, archivedAt, snoozed: true, settled: true })).toBe(
      "archived",
    );
  });

  it("names one state at a time and nothing for a chat in the list", () => {
    expect(threadStatusLineKind({ ...thread, snoozed: true, settled: true })).toBe("snoozed");
    expect(threadStatusLineKind({ ...thread, settled: true, wokeVisible: true })).toBe("settled");
    expect(threadStatusLineKind({ ...thread, wokeVisible: true })).toBe("woke");
    expect(threadStatusLineKind(thread)).toBe(null);
  });
});

describe("prepareRevertedMessageAttachments", () => {
  const file = {
    type: "file" as const,
    id: "attachment-1",
    name: "recording.zip",
    mimeType: "application/zip",
    sizeBytes: 50_000_000,
  };
  const restore = () =>
    prepareRevertedMessageAttachments({
      message: { attachments: [file] },
      environmentId,
      httpBaseUrl: "http://computer.test",
      createAssetUrl: async () =>
        AsyncResult.success({ relativeUrl: "/file", expiresAt: 0 }) as never,
    });
  /** Answers with one letter every 20 seconds, and with silence after the last. */
  const serve = (letters: string, ends: boolean) =>
    vi.stubGlobal("fetch", async (_url: string, { signal }: RequestInit) => {
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          start(controller) {
            signal?.addEventListener("abort", () => controller.error(signal.reason));
            [...letters].forEach((letter, index) =>
              setTimeout(
                () => {
                  if (signal?.aborted) return;
                  controller.enqueue(encoder.encode(letter));
                  if (ends && index === letters.length - 1) controller.close();
                },
                (index + 1) * 20_000,
              ),
            );
          },
        }),
      );
    });

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("waits for a big file on a slow line while it keeps coming", async () => {
    serve("abcdef", true);
    const files = restore();
    await vi.advanceTimersByTimeAsync(120_000);
    await expect((await files)[0]!.text()).resolves.toBe("abcdef");
  });

  it("gives up once nothing comes any more, and names the file", async () => {
    serve("ab", false);
    const files = expect(restore()).rejects.toThrow("Could not restore attachment: recording.zip");
    await vi.advanceTimersByTimeAsync(80_000);
    await files;
  });
});
