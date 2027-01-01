import { AcpRequestError, AcpTransportError } from "effect-acp/errors";
import { CodexAppServerRequestError } from "effect-codex-app-server/errors";
import * as ChatControls from "../sessionBoxes/chatControls.ts";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { expandDebugCommand } from "@t3tools/shared/debugCommand";
import * as TerminalHandoffState from "./TerminalHandoffState.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  ContextTransferId,
  GitCommandError,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  RunAttemptId,
  RunId,
  ThreadId,
  ProjectId,
  TerminalHandoffError,
  type OrchestrationV2ThreadProjection,
  type ModelSelection,
  type HarnessDefaultsState,
  type ServerProvider,
  OrchestrationV2DomainEvent,
  TurnItemId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { layerThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import { compileClaudeModelSelection } from "../claudeModelOptions.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { resolveTurnModelSelection } from "../provider/harnessDefaults.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  EMPTY_MCP_PROVIDER_SESSION_TOOLS,
  type LeftOutMcpServer,
} from "@t3tools/provider-core/server/mcpSession";
import {
  buildCodexTurnStartParams,
  CodexAppServerUnresponsiveError,
  CodexProviderCapabilitiesV2,
} from "./Adapters/CodexAdapterV2.ts";
import { providerRetryCommand } from "./ProviderRetryWorker.ts";
import { delegatedCompletionWakeDetail } from "./NotificationMailbox.ts";
import { SUBAGENTS_OFF_USER_LINE } from "@t3tools/shared/chatControls";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import { WORKSPACE_PREPARATION_INPUT } from "./workspacePreparation.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as TeamBoard from "../teamBoard/TeamBoard.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);
const isProviderWorkspaceMissingError = Schema.is(ProviderWorkspaceMissingError);

it("does not commit running state when inherited background routing cannot be read", async () => {
  const threadId = ThreadId.make("thread_provider_turn_start_projection_failure");
  const runId = RunId.make("run_provider_turn_start_projection_failure");
  const attemptId = RunAttemptId.make("attempt_provider_turn_start_projection_failure");
  const rootNodeId = NodeId.make("node_provider_turn_start_projection_failure");
  const providerThreadId = ProviderThreadId.make(
    "provider_thread_provider_turn_start_projection_failure",
  );
  const providerSessionId = ProviderSessionId.make(
    "provider_session_provider_turn_start_projection_failure",
  );
  const messageId = MessageId.make("message_provider_turn_start_projection_failure");
  const checkpointScopeId = CheckpointScopeId.make(
    "checkpoint_scope_provider_turn_start_projection_failure",
  );
  const projection = {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project_provider_turn_start_projection_failure"),
      branch: "feature/restore",
      worktreePath: "/tmp/missing-provider-turn-start-worktree",
    },
    runs: [
      {
        id: runId,
        status: "starting",
        rootNodeId,
        activeAttemptId: attemptId,
        providerThreadId,
        userMessageId: messageId,
        ordinal: 2,
      },
    ],
    nodes: [{ id: rootNodeId, checkpointScopeId }],
    attempts: [{ id: attemptId }],
    providerThreads: [{ id: providerThreadId, providerSessionId }],
    messages: [{ id: messageId, text: "Continue", attachments: [] }],
    checkpointScopes: [{ id: checkpointScopeId }],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
  let projectionReadCount = 0;
  const writeIfRunCurrent = vi.fn(() =>
    Effect.succeed({ committed: true, storedEvents: [] } as never),
  );
  const startRootRun = vi.fn(() => Effect.void);
  const pruneWorktrees = vi.fn(() => Effect.void);
  const createWorktree = vi.fn(() => Effect.succeed({} as never));
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(BackgroundCompactionService.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
        Layer.mock(EventSink.EventSinkV2)({ writeIfRunCurrent }),
        IdAllocator.layer,
        Path.layer,
        FileSystem.layerNoop({
          exists: () => Effect.succeed(false),
          makeDirectory: () => Effect.void,
        }),
        Layer.mock(GitWorkflow.GitWorkflowService)({ pruneWorktrees, createWorktree }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeed(
              Option.some({ workspaceRoot: "/tmp/provider-turn-start-project" } as never),
            ),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: () => {
            projectionReadCount += 1;
            return Effect.succeed(projection);
          },
          getTurnStartContext: () => {
            projectionReadCount += 1;
            return Effect.succeed({
              ...projection,
              relatedThreadIds: [],
              relatedProviderThreadIds: [],
              hasConversation: projection.messages.some(
                (m) =>
                  m.role === "user" &&
                  (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
              ),
            });
          },
          getInheritedBackgroundTurnItems: () => {
            projectionReadCount += 1;
            return Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({
                threadId,
                cause: "simulated inherited-background projection failure",
              }),
            );
          },
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({ startRootRun }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({}),
      ),
    ),
  );

  await Effect.gen(function* () {
    const error = yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2)
      .start({ threadId, runId })
      .pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(projectionReadCount).toBe(3);
    expect(pruneWorktrees).toHaveBeenCalledWith({
      cwd: "/tmp/provider-turn-start-project",
      only: {
        path: expect.stringMatching(/\/missing-provider-turn-start-worktree$/),
        branch: "feature/restore",
      },
    });
    expect(createWorktree).toHaveBeenCalledWith({
      cwd: "/tmp/provider-turn-start-project",
      refName: "feature/restore",
      path: "/tmp/missing-provider-turn-start-worktree",
    });
    expect(writeIfRunCurrent).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedStatus: "starting",
        events: expect.arrayContaining([
          expect.objectContaining({
            type: "run.updated",
            payload: expect.objectContaining({ status: "failed" }),
          }),
          // The run keeps the real cause, not a generic "The agent could not start this turn. Try again.".
          expect.objectContaining({
            type: "turn-item.updated",
            payload: expect.objectContaining({
              type: "error",
              title: "The turn could not start",
              failure: expect.objectContaining({
                code: "ProjectionStoreReadError",
                message: "simulated inherited-background projection failure",
              }),
            }),
          }),
        ]),
      }),
    );
    expect(startRootRun).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer), Effect.runPromise);
});

function makeLocalCommandHarness(input: {
  readonly text: string;
  readonly overview?: boolean;
  readonly selection?: ModelSelection;
  readonly driver?: ProviderDriverKind;
  readonly chatControls?: ChatControls.ChatControls["Service"];
  readonly leftOutServers?: ReadonlyArray<LeftOutMcpServer>;
  readonly teamBoard?: Layer.Layer<TeamBoard.TeamBoard>;
  readonly startTurn?: (turn: ProviderAdapter.ProviderAdapterV2TurnInput) => Effect.Effect<void>;
  readonly threadId?: ThreadId;
  readonly worktreesDir?: string;
  readonly worktreePath?: string;
  readonly fileSystem?: FileSystem.FileSystem;
  readonly previousNativeSession?: boolean;
  readonly hasRestartPrompt?: () => Effect.Effect<boolean | undefined>;
  readonly background?: {
    entries: BackgroundCompactionService.BackgroundCompactions["Service"];
    enabled: boolean;
    busy: boolean;
    /** Where the live session compacts, as the adapter reports it; unknown when undefined. */
    liveThreshold?: number;
  };
  readonly previousMessages?: ReadonlyArray<string>;
  /** The slash command is one of the agent's own, not SSHCode's sign-out. */
  readonly notAnAccountCommand?: boolean;
  readonly logoutFailure?: string;
  readonly openFailure?: unknown;
  /** Opens the session, then fails loading its provider thread. */
  readonly ensureThreadFailure?: unknown;
  /**
   * Resumes a thread that has a native ref: resume fails, the fresh-thread
   * fallback succeeds, then reading history for its handoff fails.
   */
  readonly historyReadFailureAfterFallback?: unknown;
  readonly interruptOpen?: boolean;
  /** Opening throws, as Node's `spawn` does for ENOMEM. */
  readonly openThrows?: Error;
  readonly interruptRunBeforeOpenFailure?: boolean;
  readonly writeFailure?: unknown;
  /** Loads the thread and starts the run, then fails every later state read. */
  readonly failReadsAfterRunning?: boolean;
  readonly missedHistoryReadFailure?: boolean;
}) {
  const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
  const threadId =
    input.threadId ??
    ThreadId.make(input.overview ? "overview-fresh-question" : "thread-native-account-command");
  const runId = RunId.make("run-native-account-command");
  const rootNodeId = NodeId.make("root-native-account-command");
  const attemptId = RunAttemptId.make("attempt-native-account-command");
  const providerThreadId = ProviderThreadId.make("new-provider-thread");
  const providerSessionId = ProviderSessionId.make("new-provider-session");
  const oldProviderThreadId = ProviderThreadId.make("existing-native-provider-thread");
  const oldInstanceId = ProviderInstanceId.make("antigravity-personal");
  const newInstanceId = input.selection?.instanceId ?? ProviderInstanceId.make("codex-personal");
  const checkpointScopeId = CheckpointScopeId.make("scope-native-account-command");
  const messageId = MessageId.make("message-native-account-command");
  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    id: runId,
    threadId,
    ordinal: 2,
    providerInstanceId: newInstanceId,
    modelSelection: input.selection ?? { instanceId: newInstanceId, model: "gpt-5.4" },
    providerThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: input.driver ?? ProviderDriverKind.make("codex"),
    providerInstanceId: newInstanceId,
    providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: input.overview
      ? {
          driver: ProviderDriverKind.make("codex"),
          nativeId: "old-conversation",
          strength: "strong",
        }
      : null,
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: 2,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const message: OrchestrationV2ThreadProjection["messages"][number] = {
    id: messageId,
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: input.text,
    attachments: [],
    streaming: false,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
  };
  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      activeProviderThreadId: providerThreadId,
      projectId: ProjectId.make("project-native-account-command"),
      branch: input.worktreePath === undefined ? null : "feature/restore",
      worktreePath: input.worktreePath ?? null,
    } as OrchestrationV2ThreadProjection["thread"],
    runs: [
      ...(input.missedHistoryReadFailure
        ? [
            {
              ...run,
              id: RunId.make("missed-run"),
              ordinal: 1,
              status: "failed" as const,
              activeAttemptId: RunAttemptId.make("missed-attempt"),
            },
          ]
        : []),
      ...(input.previousNativeSession
        ? [
            {
              ...run,
              id: RunId.make("previous-native-run"),
              ordinal: 1,
              status: "completed" as const,
              providerInstanceId: oldInstanceId,
              providerThreadId: oldProviderThreadId,
            },
          ]
        : []),
      run,
    ],
    attempts: [
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: newInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [
      ...(input.previousNativeSession
        ? [
            {
              ...providerThread,
              id: oldProviderThreadId,
              providerInstanceId: oldInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              lastRunOrdinal: 1,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("antigravity"),
                nativeId: "existing-session",
                strength: "strong" as const,
              },
            },
          ]
        : []),
      providerThread,
    ],
    messages: [
      ...(input.previousMessages ?? []).map((text, index) => ({
        ...message,
        id: MessageId.make(`previous-message-${index}`),
        text,
      })),
      message,
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/native-account-command",
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };
  if ("historyReadFailureAfterFallback" in input) {
    const nativeThreadRef = {
      driver: providerThread.driver,
      nativeId: "native-resume-thread",
      strength: "strong" as const,
    };
    projection = {
      ...projection,
      providerThreads: projection.providerThreads.map((candidate) =>
        candidate.id === providerThreadId ? { ...candidate, nativeThreadRef } : candidate,
      ),
    };
  }
  const events: Array<OrchestrationV2DomainEvent> = [];
  const interruptRun = () => {
    projection = {
      ...projection,
      runs: projection.runs.map((candidate) =>
        candidate.id === runId
          ? { ...candidate, status: "interrupted", completedAt: now }
          : candidate,
      ),
    };
  };
  const ensureThread = vi.fn(() =>
    Effect.sync(() => {
      if (input.interruptRunBeforeOpenFailure === true) interruptRun();
    }).pipe(
      Effect.andThen(
        Effect.fail(
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: input.ensureThreadFailure,
          }),
        ),
      ),
    ),
  );
  const resumeFallbackSession = {
    driver: providerThread.driver,
    resumeThread: () =>
      Effect.fail(
        new ProviderAdapter.ProviderAdapterEventStreamError({
          driver: providerThread.driver,
          providerSessionId,
          cause: "native thread is gone",
        }),
      ),
    ensureThread: () => Effect.succeed(providerThread),
  };
  let preparing = false;
  const release = vi.fn(() => Effect.void);
  const ensureFreshThread = vi.fn((_input: ProviderAdapter.ProviderAdapterV2EnsureThreadInput) =>
    Effect.succeed({
      ...providerThread,
      nativeThreadRef: {
        driver: providerThread.driver,
        nativeId: "fresh-conversation",
        strength: "strong" as const,
      },
    }),
  );
  const open = vi.fn(
    (_input?: Parameters<ProviderSessionManager.ProviderSessionManagerV2["Service"]["open"]>[0]) =>
      input.openThrows !== undefined
        ? Effect.die(input.openThrows)
        : input.interruptOpen === true
          ? Effect.interrupt
          : "historyReadFailureAfterFallback" in input
            ? Effect.succeed(resumeFallbackSession as never)
            : "ensureThreadFailure" in input
              ? Effect.succeed({ driver: providerThread.driver, ensureThread } as never)
              : "openFailure" in input
                ? Effect.sync(() => {
                    if (input.interruptRunBeforeOpenFailure === true) interruptRun();
                  }).pipe(
                    Effect.andThen(
                      Effect.fail(
                        isProviderWorkspaceMissingError(input.openFailure)
                          ? input.openFailure
                          : new ProviderSessionManager.ProviderSessionOpenError({
                              instanceId: newInstanceId,
                              providerSessionId,
                              cause: input.openFailure,
                            }),
                      ),
                    ),
                  )
                : input.overview ||
                    input.startTurn !== undefined ||
                    input.failReadsAfterRunning === true ||
                    input.missedHistoryReadFailure === true
                  ? Effect.succeed({
                      driver: providerThread.driver,
                      providerSession: {
                        id: providerSessionId,
                        driver: providerThread.driver,
                        providerInstanceId: newInstanceId,
                        status: "ready",
                        cwd: "/tmp/native-account-command",
                        model: null,
                        capabilities: CodexProviderCapabilitiesV2,
                        createdAt: now,
                        updatedAt: now,
                        lastError: null,
                      },
                      ...(input.startTurn === undefined ? {} : { startTurn: input.startTurn }),
                      hasRestartPrompt: input.hasRestartPrompt,
                      resumeThread: ({
                        providerThread: current,
                      }: {
                        providerThread: typeof providerThread;
                      }) => Effect.succeed(current),
                      ...(input.background === undefined
                        ? {}
                        : {
                            applyPreparedCompaction: ({
                              providerThread: current,
                            }: {
                              providerThread: typeof providerThread;
                            }) =>
                              Effect.succeed(
                                input.background?.busy
                                  ? null
                                  : {
                                      ...current,
                                      nativeThreadRef: {
                                        ...current.nativeThreadRef!,
                                        nativeId: "after",
                                      },
                                    },
                              ),
                            compactionThreshold: () =>
                              Effect.succeed(input.background?.liveThreshold),
                          }),
                      ensureThread: input.overview
                        ? ensureFreshThread
                        : () => Effect.succeed(providerThread),
                    } as never)
                  : Effect.die("A local command must not open a native session."),
  );
  const startRootRun = vi.fn<
    (input: RunExecutionService.RunExecutionServiceV2StartRootRunInput) => Effect.Effect<void>
  >(() =>
    input.overview || input.startTurn !== undefined || input.failReadsAfterRunning === true
      ? Effect.void
      : Effect.die("A local command must not start a native turn."),
  );
  const failReadIfRunning = Effect.suspend(() =>
    input.failReadsAfterRunning === true &&
    projection.runs.find((candidate) => candidate.id === runId)?.status === "running"
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "database unavailable" }),
        )
      : Effect.void,
  );
  const tryHandlePromptCommand = vi.fn(() =>
    input.background !== undefined || input.notAnAccountCommand === true
      ? Effect.succeed(false)
      : input.logoutFailure === undefined
        ? Effect.succeed(true)
        : Effect.fail(
            new ProviderSetupError({
              instanceId: oldInstanceId,
              operation: "logout",
              detail: input.logoutFailure,
            }),
          ),
  );
  const writeIfRunCurrent = vi.fn(
    ({ events: incoming, activeAttemptId, expectedStatus, expectedRuntimeMode }) =>
      "writeFailure" in input
        ? Effect.fail(
            new EventSink.EventSinkWriteError({
              eventCount: incoming.length,
              cause: input.writeFailure,
            }),
          )
        : Effect.sync(() => {
            const current = projection.runs.find((candidate) => candidate.id === runId);
            const committed =
              current !== undefined &&
              current.activeAttemptId === activeAttemptId &&
              current.status === expectedStatus &&
              (expectedRuntimeMode ?? projection.thread.runtimeMode) ===
                projection.thread.runtimeMode;
            if (committed) {
              for (const event of incoming) {
                expect(isDomainEvent(event)).toBe(true);
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
            }
            return { committed, storedEvents: [] };
          }),
  );
  const resolveRuntimePolicy = vi.fn(
    ({ thread }: Parameters<RuntimePolicy.RuntimePolicyV2Shape["resolve"]>[0]) =>
      Effect.succeed({ cwd: thread.worktreePath ?? "/tmp/native-account-command" } as never),
  );
  const createWorktree = vi.fn<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>(() =>
    Effect.succeed({} as never),
  );
  const getThreadRecords = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>(
    (_threadId, _fields, filter) =>
      filter?.turnItemRunIds !== undefined && "historyReadFailureAfterFallback" in input
        ? Effect.fail(
            new ProjectionStore.ProjectionStoreReadError({
              threadId,
              cause: input.historyReadFailureAfterFallback,
            }),
          )
        : Effect.succeed(projection),
  );
  const getTurnStartContext = vi.fn(() =>
    Effect.succeed({
      ...projection,
      relatedThreadIds: [],
      relatedProviderThreadIds: [],
      hasConversation: projection.messages.some(
        (m) =>
          m.role === "user" &&
          (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
      ),
    }),
  );
  const getInheritedBackgroundTurnItems = vi.fn<
    ProjectionStore.ProjectionStoreV2Shape["getInheritedBackgroundTurnItems"]
  >(() => Effect.succeed([]));
  const returnThreadLink = vi.fn<EventSink.EventSinkV2Shape["returnThreadLink"]>(() => Effect.void);
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(
      input.background
        ? Layer.merge(
            Layer.succeed(
              BackgroundCompactionService.BackgroundCompactions,
              input.background.entries,
            ),
            ServerSettings.layerTest({ backgroundCompactionEnabled: input.background.enabled }),
          )
        : BackgroundCompactionService.layer,
    ),
    Layer.provide(
      input.worktreesDir === undefined
        ? Layer.empty
        : layerThreadWorktreeRestore.pipe(
            Layer.provide(
              Layer.merge(
                ServerSettings.layerTest(),
                Layer.mock(ServerConfig.ServerConfig)({
                  worktreesDir: input.worktreesDir,
                } as ServerConfig.ServerConfig["Service"]),
              ),
            ),
          ),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
          prepareProviderHandoff: () => Effect.die("history read must fail first"),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          writeIfRunCurrent,
          returnThreadLink,
          readQuietPeerMessages: () => Effect.succeed([]),
        }),
        IdAllocator.layer,
        Path.layer,
        input.fileSystem === undefined
          ? FileSystem.layerNoop({ exists: () => Effect.succeed(true) })
          : Layer.succeed(FileSystem.FileSystem, input.fileSystem),
        Layer.mock(GitWorkflow.GitWorkflowService)({
          pruneWorktrees: () => Effect.void,
          createWorktree,
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeed(Option.some({ workspaceRoot: "/tmp/native-account-project" } as never)),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords,
          getThread: () => Effect.sync(() => projection.thread),
          getTurnStartContext,
          getInheritedBackgroundTurnItems,
          getRunAttemptState: (_threadId, runId) =>
            failReadIfRunning.pipe(
              Effect.map(() => projection.runs.find((run) => run.id === runId)),
            ),
          getRunModel: (_threadId, runId) =>
            Effect.sync(() => {
              const run = projection.runs.find((candidate) => candidate.id === runId);
              return (
                run && {
                  status: run.status,
                  providerInstanceId: run.providerInstanceId,
                  model: run.modelSelection.model,
                }
              );
            }),
          getTurnStartHistory: () =>
            Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({
                threadId,
                cause: input.historyReadFailureAfterFallback,
              }),
            ),
          sumTurnStartHistory: () =>
            Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({
                threadId,
                cause: input.historyReadFailureAfterFallback,
              }),
            ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open,
          release,
          holdForTurnStart: (_input, start) =>
            Effect.acquireUseRelease(
              Effect.sync(() => {
                preparing = true;
              }),
              () => start,
              () =>
                Effect.sync(() => {
                  preparing = false;
                }),
            ),
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({ tryHandlePromptCommand }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({ startRootRun }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: resolveRuntimePolicy,
        }),
        Layer.succeed(ChatControls.ChatControls, input.chatControls ?? ChatControls.make().store),
        input.teamBoard ?? Layer.empty,
        Layer.mock(McpProviderSessions.McpProviderSessions)({
          read: () =>
            Effect.succeed({
              tools: { ...EMPTY_MCP_PROVIDER_SESSION_TOOLS, leftOut: input.leftOutServers ?? [] },
            } as never),
        }),
      ),
    ),
  );
  return {
    getThreadRecords,
    getTurnStartContext,
    getInheritedBackgroundTurnItems,
    setProjection: (next: OrchestrationV2ThreadProjection) => {
      projection = next;
    },
    preparing: () => preparing,
    resolveRuntimePolicy,
    createWorktree,
    open,
    release,
    ensureFreshThread,
    writeIfRunCurrent,
    returnThreadLink,
    startRootRun,
    tryHandlePromptCommand,
    events,
    oldInstanceId,
    newInstanceId,
    attemptId,
    projection: () => projection,
    start: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
    }).pipe(Effect.provide(layer)),
    abandon: (cause: unknown) =>
      Effect.gen(function* () {
        yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).abandon({
          threadId,
          runId,
          cause,
        });
      }).pipe(Effect.provide(layer)),
    startWithRetry: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        willRetry: true,
      });
    }).pipe(Effect.provide(layer)),
    /** A first try that fails, and the next one the effect worker makes. */
    startTwice: Effect.gen(function* () {
      const starts = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
      yield* starts.start({ threadId, runId, willRetry: true }).pipe(Effect.flip);
      yield* starts.start({ threadId, runId, willRetry: true, attempt: 2 });
    }).pipe(Effect.provide(layer)),
    startSecondTry: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        willRetry: true,
        attempt: 2,
      });
    }).pipe(Effect.provide(layer)),
  };
}

effectIt.effect.each([
  [1, 0],
  [2, 2],
] as const)(
  "run %i of a chat looks %i times for background work of earlier runs",
  ([ordinal, reads]) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        overview: true,
        driver: ProviderDriverKind.make("custom"),
      });
      const projection = harness.projection();
      harness.setProjection({
        ...projection,
        runs: projection.runs.map((run) => ({ ...run, ordinal })),
      });
      yield* harness.start;

      expect(harness.startRootRun).toHaveBeenCalledOnce();
      const { loadInheritedBackgroundTurnItems } = harness.startRootRun.mock.calls[0]![0];
      // @effect-diagnostics-next-line anyUnknownInErrorContext:off - any failure fails the test.
      const inherited = yield* loadInheritedBackgroundTurnItems!();
      expect(inherited).toEqual([]);
      expect(harness.getInheritedBackgroundTurnItems).toHaveBeenCalledTimes(reads);
      for (const [asked] of harness.getInheritedBackgroundTurnItems.mock.calls)
        expect(asked.currentRunOrdinal).toBe(ordinal);
    }),
);

effectIt.effect("says in the chat which MCP server it does not get, and why", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      overview: true,
      leftOutServers: [{ name: "docs", reason: "DOCS_TOKEN is not set on this computer" }],
    });
    yield* harness.start;
    expect(
      harness.events.flatMap((event) =>
        event.type === "turn-item.updated" && event.payload.type === "system_notice"
          ? [event.payload.message]
          : [],
      ),
    ).toEqual([
      "The MCP server “docs” is left out of this chat: DOCS_TOKEN is not set on this computer.",
    ]);
  }),
);

// Claude with the 512K window reports its trigger at 479k. The copy was cut at 390k.
effectIt.effect.each([
  "manual",
  "auto",
  "leading-path",
  "other-slash",
  "early",
  "unknown-point",
  "busy",
  "off",
] as const)(
  "hands off a prepared summary at turn start exactly once, never before the live point (%s)",
  (mode) =>
    Effect.gen(function* () {
      const entries = yield* BackgroundCompactionService.BackgroundCompactions;
      const harness = makeLocalCommandHarness({
        text:
          mode === "manual"
            ? "/compact"
            : mode === "leading-path"
              ? "/home/me/app.log explain this"
              : mode === "other-slash"
                ? "/status"
                : "Continue",
        previousMessages: ["hello"],
        failReadsAfterRunning: true,
        driver: ProviderDriverKind.make("claudeAgent"),
        background: {
          entries,
          enabled: mode !== "off",
          busy: mode === "busy",
          ...(mode === "unknown-point" ? {} : { liveThreshold: 479_000 }),
        },
      });
      const projection = harness.projection();
      const pt = projection.providerThreads[0]!;
      const current = projection.runs.at(-1)!;
      const earlier = [0, 1].map((index) => ({
        ...current,
        id: RunId.make("earlier-" + index),
        ordinal: index + 1,
        activeAttemptId: RunAttemptId.make("attempt-" + index),
        status: "completed" as const,
        startedAt: current.requestedAt,
        completedAt: current.requestedAt,
      }));
      const attempts = earlier.map((prev) => ({
        ...projection.attempts[0]!,
        id: prev.activeAttemptId,
        runId: prev.id,
        status: "completed" as const,
        nativeThreadId: "before",
      }));
      harness.setProjection({
        ...projection,
        providerThreads: [
          {
            ...pt,
            status: "idle",
            nativeThreadRef: { driver: pt.driver, nativeId: "before", strength: "strong" },
          },
        ],
        runs: [...earlier, { ...current, ordinal: 3 }],
        attempts: [...attempts, ...projection.attempts],
        providerTurns: attempts.map((old, i) => ({
          id: ProviderTurnId.make("source-turn-" + i),
          providerThreadId: pt.id,
          runAttemptId: old.id,
          nodeId: old.rootNodeId,
          nativeTurnRef: null,
          ordinal: i + 1,
          status: "completed",
          startedAt: current.requestedAt,
          completedAt: current.requestedAt,
          tokenUsage: {
            // 460k grew 70k, so a forecast reached 479k; the session itself had not.
            usedTokens: i === 0 ? 390_000 : mode === "early" ? 460_000 : 480_000,
            maxTokens: 512_000,
            autoCompactThreshold: 479_000,
            updatedAt: DateTime.formatIso(current.requestedAt),
          },
        })),
      });
      const source = {
        appThreadId: projection.thread.id,
        providerThreadId: pt.id,
        providerSessionId: pt.providerSessionId!,
        providerInstanceId: current.providerInstanceId,
        sourceNativeThreadId: "before",
        modelSelection: current.modelSelection,
        requiresUnpinnedHead: true,
        usedTokensAtCut: 390_000,
      };
      expect(yield* entries.reserve(source)).toBe(true);
      expect(yield* entries.begin(source, source)).toBe(true);
      expect(
        yield* entries.finish(
          source,
          {
            nativeThreadId: "after",
            sourceNativeThreadId: "before",
            cutPoint: "test",
            afterTokenCount: 30_000,
          },
          {},
        ),
      ).toBe(true);
      // The session takes its time to open, so the chat says so until the start ends.
      const open = harness.open.getMockImplementation()!;
      harness.open.mockImplementation((input) =>
        Effect.sleep("34 seconds").pipe(Effect.andThen(open(input))),
      );
      const start = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("34 seconds");
      yield* TestClock.adjust("34 seconds");
      yield* Fiber.join(start);
      expect(harness.projection().turnItems.filter((item) => item.type === "error")).toMatchObject([
        { title: "Provider started", status: "completed" },
      ]);
      const applied = mode === "manual" || mode === "auto" || mode === "leading-path";
      expect(harness.projection().providerThreads[0]?.nativeThreadRef?.nativeId).toBe(
        applied ? "after" : "before",
      );
      expect(
        harness.events.filter(
          (event) => event.type === "turn-item.updated" && event.payload.type === "compaction",
        ),
      ).toHaveLength(applied ? 1 : 0);
      expect(harness.startRootRun).toHaveBeenCalledTimes(mode === "manual" ? 0 : 1);
      expect(harness.projection().runs.at(-1)?.status).toBe(
        mode === "manual" ? "completed" : "running",
      );
      expect(harness.getTurnStartContext).toHaveBeenCalledTimes(
        mode === "auto" || mode === "leading-path" ? 2 : 1,
      );
      // A copy that is not due yet stays for a later turn; Claude compacts as before otherwise.
      expect(yield* entries.has(pt.id)).toBe(
        mode === "early" || mode === "unknown-point" || mode === "other-slash",
      );
    }).pipe(Effect.provide(BackgroundCompactionService.layer)),
);

function startEffortTurn(
  selection: ModelSelection,
  driver: ProviderDriverKind,
  defaults: HarnessDefaultsState,
) {
  return Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      failReadsAfterRunning: true,
      selection,
      driver,
    });
    const provider: ServerProvider = {
      driver,
      instanceId: selection.instanceId,
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-14T00:00:00Z",
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: selection.model,
          name: selection.model,
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id:
                  driver === "codex"
                    ? "reasoningEffort"
                    : driver === "antigravity"
                      ? "thought_level"
                      : "effort",
                label: "Effort",
                type: "select",
                options: [
                  { id: "low", label: "Low", isDefault: true },
                  { id: "high", label: "High" },
                  { id: "xhigh", label: "Extra High" },
                  ...(driver === "codex"
                    ? [{ id: "persistent", label: "Persistent" }]
                    : [{ id: "max", label: "Max" }]),
                ],
              },
            ],
          },
        },
      ],
    };
    yield* harness.start.pipe(
      Effect.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          resolveTurnModelSelection: (input) =>
            Effect.succeed(resolveTurnModelSelection(input, [provider], defaults)),
        }),
      ),
    );
    expect(harness.projection().runs[0]?.modelSelection).toEqual(selection);
    return harness.startRootRun.mock.calls[0]![0].modelSelection;
  });
}

effectIt.effect(
  "resolves omitted Neon effort each time a run starts and leaves explicit child choices untouched",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("antigravity");
      const driver = ProviderDriverKind.make("antigravity");
      const model = "gemini-4-neon",
        speed = { id: "fastMode", value: true };
      const selection = { instanceId, model, options: [speed] };
      const defaults = {
        harnesses: { [instanceId]: { options: { thought_level: "xhigh" } } },
        modelEfforts: { [model]: { value: "high", pickedAt: 1 } },
      };
      expect((yield* startEffortTurn(selection, driver, defaults)).options).toEqual([
        speed,
        { id: "thought_level", value: "high" },
      ]);
      const explicit = { ...selection, options: [speed, { id: "thought_level", value: "xhigh" }] };
      expect(yield* startEffortTurn(explicit, driver, defaults)).toEqual(explicit);
      expect((yield* startEffortTurn(selection, driver, defaults)).options).toEqual([
        speed,
        { id: "thought_level", value: "high" },
      ]);
      expect(
        (yield* startEffortTurn(selection, driver, { harnesses: defaults.harnesses })).options,
      ).toEqual(explicit.options);
    }),
);

effectIt.effect("a turn start checks its account's limits when their reading is old", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", failReadsAfterRunning: true });
    const asked: Array<ReadonlyArray<string> | undefined> = [];
    yield* harness.start.pipe(
      Effect.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          refreshStaleUsageLimits: (instances) => Effect.sync(() => void asked.push(instances)),
          resolveTurnModelSelection: Effect.succeed,
        }),
      ),
    );
    expect(asked).toEqual([[harness.projection().runs[0]!.modelSelection.instanceId]]);
    expect(harness.startRootRun).toHaveBeenCalledOnce();
  }),
);

effectIt.effect("stops before opening Codex when the model requires an explicit mode", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue" });
    yield* harness.start.pipe(
      Effect.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          resolveTurnModelSelection: () => Effect.succeed(null),
        }),
      ),
    );
    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toContainEqual(
      expect.objectContaining({
        type: "error",
        title: "Choose an effort",
      }),
    );
  }),
);

effectIt.effect(
  "sends the instance's harness effort on a Default Astra turn without storing it",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_work");
      const selection = { instanceId, model: "gpt-6.3-astra" };
      const driver = ProviderDriverKind.make("codex");
      const defaults = { harnesses: { [instanceId]: { options: { reasoningEffort: "xhigh" } } } };
      const params = yield* buildCodexTurnStartParams({
        nativeThreadId: "astra",
        codexInput: [{ type: "text", text: "Continue" }],
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
        modelSelection: yield* startEffortTurn(selection, driver, defaults),
        hasT3Mcp: true,
      });
      expect(params.effort).toBe("xhigh");
      expect(params.collaborationMode?.settings.reasoning_effort).toBe("xhigh");
      expect(selection).not.toHaveProperty("options");
      const explicit = { ...selection, options: [{ id: "reasoningEffort", value: "persistent" }] };
      expect(yield* startEffortTurn(explicit, driver, defaults)).toEqual(explicit);
      for (const other of [
        { harnesses: {} },
        {
          harnesses: {
            [ProviderInstanceId.make("codex")]: { options: { reasoningEffort: "xhigh" } },
          },
        },
        { harnesses: { [instanceId]: { options: { reasoningEffort: "retired" } } } },
      ])
        expect((yield* startEffortTurn(selection, driver, other)).options).toEqual([
          { id: "reasoningEffort", value: "low" },
        ]);
    }),
);

effectIt.effect(
  "Default Claude turns follow changes on their own account and keep other options",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claudeAgent_work");
      const driver = ProviderDriverKind.make("claudeAgent");
      const selection = {
        instanceId,
        model: "claude-opus-5-5",
        options: [{ id: "fastMode", value: true }],
      };
      const unsupported = { harnesses: { [instanceId]: { options: { effort: "retired" } } } };
      expect(
        compileClaudeModelSelection(yield* startEffortTurn(selection, driver, unsupported)).effort,
      ).toBe("low");
      for (const effort of ["xhigh", "low"]) {
        const defaults = { harnesses: { [instanceId]: { options: { effort } } } };
        const sent = yield* startEffortTurn(selection, driver, defaults);
        expect(compileClaudeModelSelection(sent)).toMatchObject({
          effort,
          settings: { fastMode: true },
        });
        const explicit = { ...selection, options: [{ id: "effort", value: "max" }] };
        expect(yield* startEffortTurn(explicit, driver, defaults)).toEqual(explicit);
      }
    }),
);

effectIt.effect("starts an Overview question without the native session or its full history", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Why did the build fail?", overview: true });
    harness.startRootRun.mockImplementation(() =>
      Effect.sync(() => {
        expect(harness.preparing()).toBe(true);
      }),
    );
    yield* harness.start;
    expect(harness.preparing()).toBe(false);
    expect(harness.release).toHaveBeenCalledTimes(1);
    expect(harness.open.mock.calls[0]?.[0]).not.toHaveProperty("initialNativeThreadId");
    expect(
      harness.ensureFreshThread.mock.calls[0]?.[0].existingProviderThread?.nativeThreadRef,
    ).toBeNull();
    const invocation = harness.startRootRun.mock.calls[0]?.[0];
    expect(invocation).toMatchObject({
      nativeThreadHasTurns: false,
      providerThread: { nativeThreadRef: { nativeId: "fresh-conversation" } },
      message: { text: "Why did the build fail?" },
    });
    expect(invocation).not.toHaveProperty("recoveryHistory");
  }),
);

effectIt.effect(
  "retries a failed worktree restore and stops before opening a provider session",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        worktreePath: "/tmp/removed-provider-turn-worktree",
        fileSystem: FileSystem.makeNoop({
          exists: () => Effect.succeed(false),
          makeDirectory: () => Effect.void,
        }),
      });
      harness.createWorktree.mockImplementation(() =>
        Effect.fail(
          new GitCommandError({
            operation: "GitVcsDriver.createWorktree",
            command: "git",
            cwd: "/tmp/native-account-project",
            detail: "simulated checkout failure",
            exitCode: 128,
          }),
        ),
      );
      yield* harness.startWithRetry.pipe(Effect.flip);
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");
      expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
      yield* harness.start;
      expect(harness.createWorktree).toHaveBeenCalledTimes(2);
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([
        {
          type: "error",
          failure: { message: expect.stringContaining("feature/restore") },
        },
      ]);
    }),
);

effectIt.effect("recreates an empty managed checkout before a direct provider start", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreesDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-empty-" });
    const worktreePath = path.join(worktreesDir, "project", "feature");
    yield* fileSystem.makeDirectory(worktreePath, { recursive: true });
    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreePath,
      worktreesDir,
      fileSystem,
      failReadsAfterRunning: true,
    });
    yield* harness.start;
    expect(harness.createWorktree).toHaveBeenCalledWith({
      cwd: "/tmp/native-account-project",
      refName: "feature/restore",
      path: worktreePath,
    });
    expect(harness.startRootRun).toHaveBeenCalledOnce();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect.each(["cleanup-first", "startup-first"])(
  "coordinates provider startup with %s",
  (order) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-start-" });
      const worktreePath = path.join(workspaceRoot, "worktree");
      yield* fileSystem.makeDirectory(worktreePath);
      const release = yield* Deferred.make<void>();
      const openEntered = yield* Deferred.make<void>();
      const harness = makeLocalCommandHarness({
        text: "Continue",
        worktreePath,
        fileSystem,
        failReadsAfterRunning: true,
      });
      harness.createWorktree.mockImplementation(() =>
        fileSystem.makeDirectory(worktreePath).pipe(Effect.as({} as never), Effect.orDie),
      );
      const open = harness.open.getMockImplementation()!;
      harness.open.mockImplementation(() =>
        Effect.gen(function* () {
          expect(yield* fileSystem.exists(worktreePath).pipe(Effect.orDie)).toBe(true);
          yield* Deferred.succeed(openEntered, undefined);
          if (order === "startup-first") yield* Deferred.await(release);
          return yield* open();
        }),
      );
      let cleanupEntered = false;
      const cleanupEffect = withWorkspaceLease(
        worktreePath,
        Effect.gen(function* () {
          cleanupEntered = true;
          if (order === "cleanup-first") yield* Deferred.await(release);
          else {
            expect(harness.projection().providerSessions).toHaveLength(1);
            expect(harness.projection().runs.at(-1)?.status).toBe("running");
          }
          yield* fileSystem.remove(worktreePath, { recursive: true, force: true });
        }),
      );
      const cleanup =
        order === "cleanup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      if (order === "cleanup-first") expect(harness.open).not.toHaveBeenCalled();
      if (order === "startup-first") yield* Deferred.await(openEntered);
      const laterCleanup =
        order === "startup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      if (order === "startup-first") expect(cleanupEntered).toBe(false);
      yield* Deferred.succeed(release, undefined);
      if (cleanup !== undefined) yield* Fiber.join(cleanup);
      yield* Fiber.join(startup);
      if (laterCleanup !== undefined) yield* Fiber.join(laterCleanup);
      if (order === "cleanup-first") {
        expect(harness.createWorktree).toHaveBeenCalledWith({
          cwd: "/tmp/native-account-project",
          refName: "feature/restore",
          path: worktreePath,
        });
      }
      expect(harness.resolveRuntimePolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          thread: expect.objectContaining({ worktreePath }),
        }),
      );
      expect(harness.open).toHaveBeenCalledWith(
        expect.objectContaining({
          isSubagent: false,
          runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
        }),
      );
      expect(harness.startRootRun).toHaveBeenCalledWith(
        expect.objectContaining({
          appThread: expect.objectContaining({ worktreePath }),
          runtimePolicy: expect.objectContaining({ cwd: worktreePath }),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

effectIt.effect("opens a prepared run's first turn with its project setup notice", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Implement the task",
      worktreePath: "/tmp/provider-start-setup-notice",
      failReadsAfterRunning: true,
    });
    const projection = harness.projection();
    const run = projection.runs[0]!;
    const notice =
      "Project setup failed (exit 1: ERR_PNPM_FETCH_404); dependencies may be missing.";
    harness.setProjection({
      ...projection,
      turnItems: [
        {
          id: TurnItemId.make("turn-item-workspace-preparation"),
          threadId: projection.thread.id,
          runId: run.id,
          nodeId: run.rootNodeId!,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: "Workspace ready",
          startedAt: DateTime.makeUnsafe("2026-09-04T12:00:00Z"),
          completedAt: DateTime.makeUnsafe("2026-09-04T12:00:00Z"),
          updatedAt: DateTime.makeUnsafe("2026-09-04T12:00:00Z"),
          type: "command_execution",
          input: WORKSPACE_PREPARATION_INPUT,
          output: notice,
          outputIndicatesFailure: true,
          exitCode: 0,
        },
      ],
    });
    yield* harness.start;
    expect(harness.startRootRun).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({ text: `${notice}\n\nImplement the task` }),
      }),
    );
  }),
);

effectIt.effect("reads only thread state before taking the startup lease", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "/logout", previousNativeSession: true });
    yield* harness.start;
    expect(harness.getThreadRecords).toHaveBeenCalledExactlyOnceWith(
      harness.projection().thread.id,
      [],
    );
    expect(harness.getTurnStartContext).toHaveBeenCalledOnce();
    expect(harness.projection().runs.at(-1)?.status).toBe("completed");
  }),
);

effectIt.effect("reads current startup state after waiting for the workspace lease", () =>
  Effect.gen(function* () {
    const worktreePath = "/tmp/provider-start-fresh-state";
    const release = yield* Deferred.make<void>();
    const readEntered = yield* Deferred.make<void>();
    const harness = makeLocalCommandHarness({
      text: "Continue",
      worktreePath,
      failReadsAfterRunning: true,
    });
    harness.getThreadRecords.mockImplementationOnce(() =>
      Deferred.succeed(readEntered, undefined).pipe(Effect.as(harness.projection())),
    );
    const holder = yield* withWorkspaceLease(worktreePath, Deferred.await(release)).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(readEntered);
    expect(harness.getTurnStartContext).not.toHaveBeenCalled();
    const projection = harness.projection();
    harness.setProjection({
      ...projection,
      runs: projection.runs.map((run) => ({ ...run, status: "running" })),
    });
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(holder);
    yield* Fiber.join(startup);
    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
  }),
);

effectIt.effect.each([
  { boundary: "policy resolution", nativeMode: "ensure", loss: "replaced" },
  { boundary: "policy resolution", nativeMode: "ensure", loss: "interrupted" },
  { boundary: "session opening", nativeMode: "ensure", loss: "replaced" },
  { boundary: "session opening", nativeMode: "ensure", loss: "interrupted" },
  { boundary: "session opening", nativeMode: "resume", loss: "replaced" },
  { boundary: "session opening", nativeMode: "fork", loss: "replaced" },
])(
  "does not continue $nativeMode startup when $loss during $boundary",
  ({ boundary, nativeMode, loss }) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const gate = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const harness = makeLocalCommandHarness({ text: "Continue" });
      const projection = harness.projection();
      const run = projection.runs[0]!;
      const providerThread = projection.providerThreads[0]!;
      if (nativeMode === "resume") {
        harness.setProjection({
          ...projection,
          providerThreads: [
            {
              ...providerThread,
              nativeThreadRef: {
                driver: providerThread.driver,
                nativeId: "existing",
                strength: "strong",
              },
            },
          ],
        });
      } else if (nativeMode === "fork") {
        const sourceThreadId = ThreadId.make("fork-source");
        harness.getThreadRecords.mockReturnValue(
          Effect.succeed({
            ...projection,
            thread: { ...projection.thread, id: sourceThreadId },
          }),
        );
        harness.setProjection({
          ...projection,
          contextTransfers: [
            {
              id: ContextTransferId.make("pending-fork"),
              type: "fork",
              sourceThreadId,
              targetThreadId: projection.thread.id,
              sourcePoint: { threadId: sourceThreadId, runId: run.id },
              basePoint: null,
              sourceProviderInstanceId: run.providerInstanceId,
              targetProviderInstanceId: run.providerInstanceId,
              targetRunId: run.id,
              status: "pending",
              resolution: null,
              createdBy: "user",
              error: null,
              createdAt: projection.updatedAt,
              updatedAt: projection.updatedAt,
              consumedAt: null,
            },
          ],
        });
      }
      const ensureThread = vi.fn(() => Effect.succeed(providerThread));
      const resumeThread = vi.fn(() => Effect.succeed(providerThread));
      const forkThread = vi.fn(() => Effect.succeed(providerThread));
      harness.open.mockReturnValue(
        (boundary === "session opening" ? gate : Effect.void).pipe(
          Effect.as({
            driver: providerThread.driver,
            ensureThread,
            resumeThread,
            forkThread,
          } as never),
        ),
      );
      if (boundary === "policy resolution") {
        harness.resolveRuntimePolicy.mockReturnValue(
          gate.pipe(Effect.as({ cwd: "/tmp/native-account-command" } as never)),
        );
      }

      const startup = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(entered);
      const current = harness.projection();
      const replacementId = RunAttemptId.make("replacement-attempt");
      const updated = {
        ...current,
        runs: current.runs.map((candidate) =>
          loss === "replaced"
            ? { ...candidate, activeAttemptId: replacementId }
            : { ...candidate, status: "interrupted" as const, completedAt: current.updatedAt },
        ),
        attempts:
          loss === "replaced"
            ? [
                ...current.attempts,
                { ...current.attempts[0]!, id: replacementId, attemptOrdinal: 2 },
              ]
            : current.attempts,
      };
      harness.setProjection(updated);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(startup);

      expect(harness.open).toHaveBeenCalledTimes(boundary === "session opening" ? 1 : 0);
      expect(ensureThread).not.toHaveBeenCalled();
      expect(resumeThread).not.toHaveBeenCalled();
      expect(forkThread).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
      expect(harness.events).toEqual([]);
      expect(harness.projection()).toEqual(updated);
    }),
);

effectIt.effect("starts another provider in the same checkout while a turn is pending", () =>
  Effect.gen(function* () {
    const worktreePath = "/tmp/provider-start-shared-checkout";
    const turnEntered = yield* Deferred.make<void>();
    const releaseTurn = yield* Deferred.make<void>();
    const first = makeLocalCommandHarness({
      text: "Continue",
      worktreePath,
      failReadsAfterRunning: true,
    });
    const second = makeLocalCommandHarness({
      text: "Continue",
      worktreePath,
      failReadsAfterRunning: true,
    });
    first.startRootRun.mockImplementation(() =>
      Deferred.succeed(turnEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseTurn))),
    );
    const pending = yield* first.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(turnEntered);
    yield* second.start;
    expect(second.startRootRun).toHaveBeenCalledOnce();
    expect(second.projection().runs.at(-1)?.status).toBe("running");
    yield* Deferred.succeed(releaseTurn, undefined);
    yield* Fiber.join(pending);
  }),
);

effectIt.live("opens different chats' provider sessions concurrently in the same checkout", () =>
  Effect.gen(function* () {
    const worktreePath = "/tmp/provider-start-concurrent-shared-checkout";
    const releaseOpen = yield* Deferred.make<void>();
    const starts = [ThreadId.make("concurrent-first"), ThreadId.make("concurrent-second")].map(
      (threadId) =>
        makeLocalCommandHarness({
          text: "Continue",
          threadId,
          worktreePath,
          failReadsAfterRunning: true,
        }),
    );
    const opening = yield* Effect.forEach(starts, (harness) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const open = harness.open.getMockImplementation()!;
        harness.open.mockImplementation((input) =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseOpen)),
            Effect.andThen(open(input)),
          ),
        );
        const fiber = yield* harness.start.pipe(Effect.forkScoped({ startImmediately: true }));
        return { entered, fiber };
      }),
    );
    yield* Effect.forEach(opening, ({ entered }) => Deferred.await(entered)).pipe(
      Effect.timeout("30 seconds"),
    );
    const exclusiveEntered = yield* Deferred.make<void>();
    const mutation = yield* withWorkspaceLease(
      worktreePath,
      Deferred.succeed(exclusiveEntered, undefined),
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    expect(yield* Deferred.isDone(exclusiveEntered)).toBe(false);
    yield* Deferred.succeed(releaseOpen, undefined);
    yield* Effect.forEach(opening, ({ fiber }) => Fiber.join(fiber));
    yield* Fiber.join(mutation);
    for (const harness of starts) {
      expect(harness.projection().runs.at(-1)?.status).toBe("running");
    }
  }),
);

effectIt.effect("terminalizes a starting run when its provider session cannot open", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("DESCRIPTION is not valid ACP JSON"),
    });

    yield* harness.start;

    expect(harness.open).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.writeIfRunCurrent).toHaveBeenCalledWith(
      expect.objectContaining({
        activeAttemptId: harness.attemptId,
        expectedStatus: "starting",
      }),
    );
    const projection = harness.projection();
    expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.attempts[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.nodes[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.turnItems).toMatchObject([
      {
        type: "error",
        status: "failed",
        failure: {
          class: "provider_error",
          message: "DESCRIPTION is not valid ACP JSON",
        },
      },
    ]);
  }),
);

effectIt.effect("preserves an actionable ACP model rejection through session startup", () =>
  Effect.gen(function* () {
    const message =
      'The agent did not accept the model "named". Choose another model for this provider, then retry.';
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver: ProviderDriverKind.make("acpRegistry"),
        providerSessionId: ProviderSessionId.make("rejected-model"),
        cause: Object.assign(new Error(message), { _tag: "AcpModelSelectionError" }),
      }),
    });
    yield* harness.start;
    expect(harness.projection().turnItems).toMatchObject([{ type: "error", failure: { message } }]);
  }),
);

effectIt.effect("leaves the run starting when a session-open failure will be retried", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("provider session rejected"),
    });

    const error = yield* harness.startWithRetry.pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
  }),
);

effectIt.effect.each(["openFailure", "ensureThreadFailure", "Codex"] as const)(
  "a program that never answers at its start is tried twice, not five times (%s)",
  (stage) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        ...(stage === "Codex"
          ? {
              ensureThreadFailure: new CodexAppServerUnresponsiveError({ method: "thread/start" }),
            }
          : {
              [stage]: new AcpTransportError({
                operation: "call-rpc",
                method: "initialize",
                detail: "initialize timed out waiting for RPC response",
                cause: undefined,
              }),
            }),
      });

      yield* harness.startWithRetry.pipe(Effect.flip);
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");

      yield* harness.startSecondTry;
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([
        { type: "error", failure: { message: expect.stringContaining("did not answer in time") } },
      ]);
    }),
);

effectIt.effect.each([
  ["AcpModelSelectionError", 'The agent did not accept the model "named".'],
  ["AcpRequestError", "Authentication required"],
] as const)(
  "a program that refuses the model or the account is tried twice (%s)",
  ([_tag, message]) =>
    Effect.gen(function* () {
      const refusal = { _tag, code: -32000, errorMessage: message };
      const harness = makeLocalCommandHarness({
        text: "Continue",
        openFailure: new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver: ProviderDriverKind.make("acpRegistry"),
          providerSessionId: ProviderSessionId.make("refused"),
          cause: Object.assign(new Error(message), refusal),
        }),
      });

      yield* harness.startWithRetry.pipe(Effect.flip);
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");

      yield* harness.startSecondTry;
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    }),
);

effectIt.effect.each([
  [
    new ProviderTurnStart.ProviderTurnStartError({
      runId: RunId.make("run-native-account-command"),
      cause: new TerminalHandoffError({
        message: "This chat is open in Terminal. Bring it back to send here.",
      }),
    }),
    "This chat is open in Terminal. Bring it back to send here.",
  ],
  [
    new ProviderTurnControlService.ProviderTurnControlError({
      threadId: ThreadId.make("thread-native-account-command"),
      operation: "restart",
      providerTurnId: ProviderTurnId.make("turn-that-would-not-stop"),
      cause: "Provider turn turn-that-would-not-stop did not terminalize before restart.",
    }),
    "The turn before this one could not be stopped. Send your message again.",
  ],
] as const)("a start given up while the run waits to begin fails the run: %s", ([cause, message]) =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue" });
    yield* harness.abandon(cause);
    expect(harness.projection()).toMatchObject({
      runs: [{ status: "failed" }],
      attempts: [{ status: "failed" }],
      nodes: [{ status: "failed" }],
      turnItems: [{ type: "error", status: "failed", failure: { message } }],
    });
    const [run] = harness.projection().runs;
    expect(run?.completedAt).not.toBeNull();
  }),
);

effectIt.effect("a start given up leaves a run alone that began or ended meanwhile", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", failReadsAfterRunning: true });
    yield* harness.start;
    expect(harness.projection().runs.at(-1)?.status).toBe("running");
    const before = harness.projection();
    yield* harness.abandon(new Error("a late failure"));
    expect(harness.projection()).toEqual(before);
  }),
);

effectIt.effect(
  "a conversation that took too long to load once is asked for again, not replaced",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        historyReadFailureAfterFallback: new Error("the replacement was reached"),
      });
      const driver = ProviderDriverKind.make("grok");
      const resumeThread = vi.fn(() =>
        Effect.fail(
          new ProviderAdapter.ProviderAdapterResumeThreadError({
            driver,
            providerSessionId: ProviderSessionId.make("new-provider-session"),
            providerThreadId: ProviderThreadId.make("new-provider-thread"),
            cause: new AcpTransportError({
              operation: "call-rpc",
              method: "session/load",
              detail: "session/load timed out waiting for RPC response or replay idle gap",
              cause: undefined,
            }),
          }),
        ),
      );
      const ensureThread = vi.fn(() => Effect.succeed(harness.projection().providerThreads[0]!));
      harness.open.mockImplementation(() =>
        Effect.succeed({ driver, resumeThread, ensureThread } as never),
      );

      yield* harness.startWithRetry.pipe(Effect.flip);
      expect(resumeThread).toHaveBeenCalledOnce();
      expect(ensureThread).not.toHaveBeenCalled();
      expect(harness.projection().runs.at(-1)?.status).toBe("starting");

      // The second one tells more than a busy computer: the chat goes on in a new conversation.
      yield* harness.startSecondTry.pipe(Effect.flip);
      expect(resumeThread).toHaveBeenCalledTimes(2);
      expect(ensureThread).toHaveBeenCalled();
    }),
);

effectIt.effect.each([true, false])(
  "tells the agent whether the conversation to load ever took a prompt: %s",
  (hasTurns) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "Continue" });
      const providerThread = harness.projection().providerThreads[0]!;
      const nativeThreadRef = {
        driver: providerThread.driver,
        nativeId: "the-loaded-one",
        strength: "strong" as const,
      };
      harness.setProjection({
        ...harness.projection(),
        providerThreads: [{ ...providerThread, nativeThreadRef }],
        attempts: harness.projection().attempts.map((attempt) => ({
          ...attempt,
          providerThreadId: providerThread.id,
          nativeThreadId: hasTurns ? nativeThreadRef.nativeId : "an-earlier-one",
        })),
      });
      const resumeThread = vi.fn((_input: { readonly hasTurns?: boolean }) =>
        Effect.die("only the question matters here"),
      );
      harness.open.mockImplementation(() =>
        Effect.succeed({ driver: providerThread.driver, resumeThread } as never),
      );
      yield* harness.start.pipe(Effect.exit);
      expect(resumeThread.mock.calls[0]?.[0].hasTurns).toBe(hasTurns);
    }),
);

effectIt.effect.each([
  ["whose messages are only in it is not answered by a new one", undefined, false],
  ["whose messages are here goes on in a new one", "v1_import", true],
] as const)("a chat opened from an agent's session that is gone, %s", ([, historyOrigin, goesOn]) =>
  Effect.gen(function* () {
    const driver = ProviderDriverKind.make("acpRegistry");
    const harness = makeLocalCommandHarness({
      text: "Continue",
      driver,
      threadId: IdAllocator.deriveThreadFromProviderThread({
        driver,
        providerInstanceId: ProviderInstanceId.make("codex-personal"),
        nativeThreadId: "native-resume-thread",
      }),
      historyReadFailureAfterFallback: new Error("the replacement was reached"),
    });
    const { thread } = harness.projection();
    harness.setProjection({
      ...harness.projection(),
      thread: historyOrigin === undefined ? thread : { ...thread, historyOrigin },
    });
    const resumeThread = vi.fn(() =>
      Effect.fail(
        new ProviderAdapter.ProviderAdapterResumeThreadError({
          driver,
          providerSessionId: ProviderSessionId.make("new-provider-session"),
          providerThreadId: ProviderThreadId.make("new-provider-thread"),
          cause: new Error("session not found"),
        }),
      ),
    );
    const ensureThread = vi.fn(() => Effect.succeed(harness.projection().providerThreads[0]!));
    harness.open.mockImplementation(() =>
      Effect.succeed({ driver, resumeThread, ensureThread } as never),
    );

    yield* harness.start.pipe(Effect.exit);
    expect(resumeThread).toHaveBeenCalledOnce();
    expect(ensureThread.mock.calls.length > 0).toBe(goesOn);
    if (goesOn) return;
    expect(harness.projection()).toMatchObject({
      runs: [{ status: "failed" }],
      turnItems: [
        {
          type: "error",
          title: "The turn could not start",
          failure: { message: "session not found" },
        },
      ],
    });
  }),
);

effectIt.effect("a permission mode picked while the program opens counts for that turn", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      failReadsAfterRunning: true,
      leftOutServers: [{ name: "docs", reason: "DOCS_KEY is not set" }],
    });
    const open = harness.open.getMockImplementation()!;
    harness.open.mockImplementationOnce((input) =>
      Effect.suspend(() => {
        const projection = harness.projection();
        harness.setProjection({
          ...projection,
          thread: { ...projection.thread, runtimeMode: "approval-required" },
        });
        return open(input);
      }),
    );
    yield* harness.start;
    expect(harness.open).toHaveBeenCalledTimes(2);
    expect(harness.resolveRuntimePolicy.mock.lastCall![0].thread.runtimeMode).toBe(
      "approval-required",
    );
    expect(harness.startRootRun).toHaveBeenCalledOnce();
    expect(harness.startRootRun.mock.calls[0]![0].appThread.runtimeMode).toBe("approval-required");
    // Said once per chat, and not used up by the first begin.
    expect(harness.projection().turnItems.map((item) => item.title)).toContain(
      "MCP server left out",
    );
  }),
);

effectIt.effect("a permission mode picked just before the turn runs counts for it too", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", failReadsAfterRunning: true });
    const setMode = (runtimeMode: "full-access" | "approval-required") => {
      const projection = harness.projection();
      harness.setProjection({ ...projection, thread: { ...projection.thread, runtimeMode } });
    };
    setMode("full-access");
    const write = harness.writeIfRunCurrent.getMockImplementation()!;
    harness.writeIfRunCurrent.mockImplementationOnce(
      (input) =>
        Effect.suspend(() => {
          setMode("approval-required");
          return write(input);
        }) as never,
    );
    yield* harness.start;
    expect(harness.open).toHaveBeenCalledTimes(2);
    expect(harness.startRootRun).toHaveBeenCalledOnce();
    expect(harness.startRootRun.mock.calls[0]![0].appThread.runtimeMode).toBe("approval-required");
  }),
);

effectIt.effect("a start that begins again in a new mode still tells what is told once", () =>
  Effect.gen(function* () {
    const chatControls = ChatControls.make().store;
    const harness = makeLocalCommandHarness({
      text: "Continue",
      failReadsAfterRunning: true,
      chatControls,
      leftOutServers: [{ name: "docs", reason: "DOCS_KEY is not set" }],
    });
    const projection = harness.projection();
    const threadId = projection.thread.id;
    const setMode = (runtimeMode: "full-access" | "approval-required") => {
      harness.setProjection({
        ...harness.projection(),
        thread: {
          ...projection.thread,
          activeProviderThreadId: projection.providerThreads[0]!.id,
          runtimeMode,
        },
      });
    };
    setMode("full-access");
    yield* chatControls.command({ action: "subagents", threadId, enabled: false });
    const write = harness.writeIfRunCurrent.getMockImplementation()!;
    harness.writeIfRunCurrent.mockImplementationOnce(
      (input) =>
        Effect.suspend(() => {
          setMode("approval-required");
          return write(input);
        }) as never,
    );
    yield* harness.start;
    expect(harness.startRootRun).toHaveBeenCalledOnce();
    const { text } = harness.startRootRun.mock.calls[0]![0].message;
    expect(text).toContain(SUBAGENTS_OFF_USER_LINE);
    expect(harness.projection().turnItems.map((item) => item.title)).toContain(
      "MCP server left out",
    );
  }),
);

effectIt.effect(
  "a left-out server is named by the start that is saved, not by one that failed",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        failReadsAfterRunning: true,
        leftOutServers: [{ name: "docs", reason: "DOCS_KEY is not set" }],
      });
      harness.writeIfRunCurrent.mockImplementationOnce(({ events }) =>
        Effect.fail(
          new EventSink.EventSinkWriteError({
            eventCount: events.length,
            cause: Object.assign(new Error("database is locked"), { errcode: 5 }),
          }),
        ),
      );
      yield* harness.startTwice;
      expect(harness.projection().runs.at(-1)?.status).toBe("running");
      expect(harness.projection().turnItems.map((item) => item.title)).toEqual([
        "MCP server left out",
      ]);
    }),
);

effectIt.effect("says after 20 seconds that a silent program is still starting", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", failReadsAfterRunning: true });
    const answered = yield* Deferred.make<void>();
    const open = harness.open.getMockImplementation()!;
    harness.open.mockImplementation((input) =>
      Deferred.await(answered).pipe(Effect.andThen(open(input))),
    );
    const start = yield* harness.start.pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("19 seconds");
    expect(harness.projection().turnItems).toEqual([]);
    yield* TestClock.adjust("1 second");
    expect(harness.projection().turnItems).toMatchObject([
      {
        type: "error",
        status: "running",
        failure: { message: "The provider is still starting and has not answered yet." },
      },
    ]);
    yield* TestClock.adjust("14 seconds");
    yield* Deferred.succeed(answered, undefined);
    yield* Fiber.join(start);
    expect(harness.projection().runs.at(-1)?.status).toBe("running");
    expect(harness.projection().turnItems).toMatchObject([
      { status: "completed", failure: { message: "The provider started after 34s." } },
    ]);
  }),
);

effectIt.effect("a slow start that fails twice keeps one row, which ends as the failure", () =>
  Effect.gen(function* () {
    const silent = new AcpTransportError({
      operation: "call-rpc",
      method: "initialize",
      detail: "initialize timed out waiting for RPC response",
      cause: undefined,
    });
    const harness = makeLocalCommandHarness({ text: "Continue", openFailure: silent });
    const open = harness.open.getMockImplementation()!;
    harness.open.mockImplementation((input) =>
      Effect.sleep("90 seconds").pipe(Effect.andThen(open(input))),
    );
    const first = yield* harness.startWithRetry.pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* TestClock.adjust("90 seconds");
    yield* Fiber.join(first);
    const [row] = harness.projection().turnItems;
    expect(row).toMatchObject({ type: "error", status: "running" });
    const second = yield* harness.startSecondTry.pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("90 seconds");
    yield* Fiber.join(second);
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toMatchObject([
      {
        id: row!.id,
        type: "error",
        status: "failed",
        failure: { message: expect.stringContaining("did not answer in time") },
      },
    ]);
  }),
);

effectIt.effect("a second try that fails in another way is still retried", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("provider session rejected"),
    });
    yield* harness.startSecondTry.pipe(Effect.flip);
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
  }),
);

effectIt.effect("reports a missing workspace on the first start attempt", () =>
  Effect.gen(function* () {
    const error = new ProviderWorkspaceMissingError({
      threadId: "thread-native-account-command",
      cwd: "/missing-workspace",
    });
    const harness = makeLocalCommandHarness({ text: "Continue", openFailure: error });

    yield* harness.startWithRetry;
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toMatchObject([
      // Not the account's or the model's failure: no other one gets past it.
      { type: "error", failure: { class: "unknown", code: error._tag, message: error.message } },
    ]);
    expect(harness.startRootRun).not.toHaveBeenCalled();
  }),
);

effectIt.effect.each(["openFailure", "ensureThreadFailure"] as const)(
  "parks a turn as soon as its %s reports a lost network",
  (stage) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Do the work.",
        [stage]: new Error("getaddrinfo ENOTFOUND provider.example"),
      });
      yield* harness.startWithRetry;
      const after = harness.projection();
      const run = after.runs.at(-1)!;
      expect(run.status).toBe("failed");
      expect(run.startedAt).toBeNull();
      expect(run.automaticProviderRetry?.status).toBe("scheduled");
      expect(run.automaticProviderRetry?.networkDeadline).toBeDefined();
      expect(after.turnItems.at(-1)).toMatchObject({
        type: "error",
        automaticProviderRetry: run.automaticProviderRetry,
      });
      expect(harness.startRootRun).not.toHaveBeenCalled();
    }),
);

effectIt.effect("keeps a session-open failure retryable when terminal persistence fails", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("provider session rejected"),
      writeFailure: new Error("database unavailable"),
    });

    const error = yield* harness.start.pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(harness.writeIfRunCurrent).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    expect(harness.events).toEqual([]);
  }),
);

effectIt.effect("fails the run without a retry when the provider needs sign-in", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver: ProviderDriverKind.make("antigravity"),
        providerSessionId: ProviderSessionId.make("new-provider-session"),
        requiresSignIn: true,
      }),
    });

    yield* harness.startWithRetry;

    expect(harness.open).toHaveBeenCalledOnce();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toMatchObject([
      {
        type: "error",
        status: "failed",
        failure: {
          class: "provider_error",
          message: "Failed to open antigravity provider session new-provider-session.",
        },
      },
    ]);
  }),
);

effectIt.effect("settles the run when the last attempt to open its session throws", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openThrows: new Error("spawn ENOMEM"),
    });

    expect((yield* Effect.exit(harness.startWithRetry))._tag).toBe("Failure");
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");

    expect((yield* Effect.exit(harness.start))._tag).toBe("Failure");
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toMatchObject([
      {
        type: "error",
        title: "The turn could not start",
        failure: { message: "spawn ENOMEM" },
      },
    ]);
  }),
);

effectIt.effect("does not terminalize a provider-session open interruption", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", interruptOpen: true });

    const exit = yield* Effect.exit(harness.start);

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    expect(harness.events).toEqual([]);
  }),
);

effectIt.effect("does not overwrite a run interrupted while its provider session opens", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      openFailure: new Error("provider session rejected"),
      interruptRunBeforeOpenFailure: true,
    });

    yield* harness.start;

    expect(harness.writeIfRunCurrent).toHaveBeenCalledOnce();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    const projection = harness.projection();
    expect(projection.runs.at(-1)?.status).toBe("interrupted");
    expect(projection.attempts[0]?.status).toBe("pending");
    expect(projection.nodes[0]?.status).toBe("pending");
    expect(projection.turnItems).toEqual([]);
    expect(harness.events).toEqual([]);
  }),
);

effectIt.effect("preserves the native Codex thread-store error on thread creation", () =>
  Effect.gen(function* () {
    const message =
      "error creating thread: Fatal error: Failed to initialize session: thread-store internal error: failed to open";
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: CodexAppServerRequestError.fromProtocolError(
        { code: -32603, message },
        "thread/start",
        "2",
      ),
    });
    yield* harness.start;
    expect(harness.projection().turnItems).toMatchObject([
      { failure: { class: "provider_error", message } },
    ]);
    expect(harness.startRootRun).not.toHaveBeenCalled();
  }),
);

effectIt.effect("fails a starting run when its last start attempt cannot load the thread", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: new Error("Pi RPC read failed: pi process exited with code 1."),
    });

    yield* harness.start;

    expect(harness.startRootRun).not.toHaveBeenCalled();
    const projection = harness.projection();
    expect(projection.runs.at(-1)).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.attempts[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.nodes[0]).toMatchObject({ status: "failed", startedAt: null });
    expect(projection.turnItems).toMatchObject([
      {
        type: "error",
        title: "The turn could not start",
        failure: {
          class: "provider_error",
          message: "Pi RPC read failed: pi process exited with code 1.",
        },
      },
    ]);
  }),
);

effectIt.effect.each(["openFailure", "ensureThreadFailure"] as const)(
  "settles a provider quota at %s even when the outbox has retries left",
  (stage) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        [stage]: new Error("HTTP 429: Resource exhausted."),
      });
      yield* harness.startWithRetry;
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([
        { failure: { class: "usage_limit", retryable: false } },
      ]);
      expect(harness.startRootRun).not.toHaveBeenCalled();
    }),
);

effectIt.effect("preserves the quota inside an ACP session setup refusal", () =>
  Effect.gen(function* () {
    const details = "Token quota is exhausted. It will reset at 2026-12-01 00:00 UTC.";
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: new AcpRequestError({
        code: -32603,
        errorMessage: "Internal error",
        data: { details },
      }),
    });
    yield* harness.startWithRetry;
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toMatchObject([
      {
        failure: {
          class: "usage_limit",
          message: details,
          retryable: false,
          resetAt: "2026-12-01T00:00:00.000Z",
        },
      },
    ]);
  }),
);

effectIt.effect("a remote subagent refused at setup still checks its limit after a restart", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: new AcpRequestError({
        code: 429,
        errorMessage: "Usage limit reached. Resets at 2026-12-01T00:00Z.",
      }),
    });
    const projection = harness.projection();
    const parentThreadId = ThreadId.make("lead");
    harness.setProjection({
      ...projection,
      thread: {
        ...projection.thread,
        lineage: {
          rootThreadId: parentThreadId,
          parentThreadId,
          parentEnvironmentId: EnvironmentId.make("other"),
          relationshipToParent: "subagent",
        },
      },
    });
    yield* harness.startWithRetry;
    const run = harness.projection().runs.at(-1)!;
    expect(run.status).toBe("failed");
    expect(harness.writeIfRunCurrent).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: run.id,
        effects: [
          expect.objectContaining({
            request: { type: "provider-continuation.await", sourceRunId: run.id },
          }),
        ],
      }),
    );
  }),
);

effectIt.effect("settles the run even if decoding its optional reset time throws", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: new AcpRequestError({
        code: 429,
        errorMessage: "Usage limit reached. Resets at 2026-12-01T00:00Z.",
      }),
    });
    const parse = Date.parse;
    const clock = vi.spyOn(Date, "parse").mockImplementation((value) => {
      if (value === "2026-12-01T00:00Z") throw new RangeError("Invalid date");
      return parse(value);
    });
    try {
      yield* harness.startWithRetry;
      expect(clock).toHaveBeenCalledWith("2026-12-01T00:00Z");
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(harness.projection().turnItems).toMatchObject([{ failure: { class: "usage_limit" } }]);
      expect(harness.projection().turnItems[0]).not.toHaveProperty("failure.resetAt");
    } finally {
      clock.mockRestore();
    }
  }),
);

effectIt.effect("leaves the run starting when a thread-load failure will be retried", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: new Error("pi process exited with code 1"),
    });

    const error = yield* harness.startWithRetry.pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
  }),
);

effectIt.effect("keeps a thread-load failure retryable when terminal persistence fails", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: new Error("pi process exited with code 1"),
      writeFailure: new Error("database unavailable"),
    });

    const error = yield* harness.start.pipe(Effect.flip);

    expect(error._tag).toBe("ProviderTurnStartError");
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    expect(harness.events).toEqual([]);
  }),
);

effectIt.effect(
  "settles a store failure after the provider loaded the thread on the last attempt",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        historyReadFailureAfterFallback: new Error("database unavailable"),
      });

      const error = yield* harness.start.pipe(Effect.flip);

      expect(error._tag).toBe("ProviderTurnStartError");
      expect((error.cause as { _tag?: string } | undefined)?._tag).toBe("ProjectionStoreReadError");
      expect(harness.writeIfRunCurrent).toHaveBeenCalledOnce();
      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(harness.startRootRun).not.toHaveBeenCalled();
    }),
);

effectIt.effect(
  "does not replay an automatic retry into a fresh transcript when native resume fails",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Continue",
        historyReadFailureAfterFallback: new Error("must not read fallback history"),
      });
      const before = harness.projection();
      harness.setProjection({
        ...before,
        runs: before.runs.map((run) => ({
          ...run,
          providerRetryContinuationOfRunId: RunId.make("previous-capacity-failure"),
          automaticProviderRetry: { attempt: 1, status: "started", scheduledAt: null },
        })),
      });
      yield* harness.start;
      const after = harness.projection();
      expect(after.runs.at(-1)?.status).toBe("failed");
      expect(after.providerThreads[0]?.nativeThreadRef?.nativeId).toBe("native-resume-thread");
      expect(after.contextTransfers).toEqual([]);
      expect(harness.startRootRun).not.toHaveBeenCalled();
    }),
);

effectIt.effect("reads missed history before marking the run running", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", missedHistoryReadFailure: true });
    yield* harness.startWithRetry.pipe(Effect.flip);
    expect(harness.projection().runs.at(-1)?.status).toBe("starting");
    expect(harness.writeIfRunCurrent).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    yield* harness.start.pipe(Effect.flip);
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.startRootRun).not.toHaveBeenCalled();
  }),
);

effectIt.effect(
  "records retry preparation before app-side running reaches provider execution",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "Continue", failReadsAfterRunning: true });
      const projection = harness.projection();
      harness.setProjection({
        ...projection,
        runs: projection.runs.map((run) => ({
          ...run,
          providerRetryContinuationOfRunId: RunId.make("previous-capacity-failure"),
          automaticProviderRetry: { attempt: 1, status: "started", scheduledAt: null },
        })),
      });
      yield* harness.start;
      const after = harness.projection();
      expect(after.runs.at(-1)?.status).toBe("running");
      expect(after.attempts[0]?.providerStartRequested).toBe(false);
      expect(harness.startRootRun.mock.calls[0]?.[0].attempt.providerStartRequested).toBe(false);
      expect(after.providerTurns).toEqual([]);
    }),
);

effectIt.effect("does not mistake a failed state read for a superseded run", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Continue", failReadsAfterRunning: true });

    yield* harness.start;

    expect(harness.projection().runs.at(-1)?.status).toBe("running");
    const controls = harness.startRootRun.mock.calls[0]?.[0];
    expect(controls).toBeDefined();
    if (controls === undefined) return;
    // "false" would skip the provider turn or the terminal write and leave the
    // run active. A read failure must reach the caller instead.
    const startCheck = yield* Effect.flip(controls.shouldStartProviderTurn!());
    const finalizeCheck = yield* Effect.flip(controls.shouldFinalizeRun!());
    expect(startCheck._tag).toBe("ProjectionStoreReadError");
    expect(finalizeCheck._tag).toBe("ProjectionStoreReadError");
  }),
);

effectIt.effect("does not overwrite a run interrupted while its thread loads", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue",
      ensureThreadFailure: new Error("pi process exited with code 1"),
      interruptRunBeforeOpenFailure: true,
    });

    yield* harness.start;

    expect(harness.projection().runs.at(-1)?.status).toBe("interrupted");
    expect(harness.projection().turnItems).toEqual([]);
    expect(harness.events).toEqual([]);
  }),
);

effectIt.effect(
  "signs out the existing native provider before opening the newly selected provider",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "/logout", previousNativeSession: true });

      yield* harness.start;
      yield* harness.start;

      expect(harness.tryHandlePromptCommand).toHaveBeenCalledExactlyOnceWith({
        instanceId: harness.oldInstanceId,
        text: "/logout",
        hasAttachments: false,
      });
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.startRootRun).not.toHaveBeenCalled();
      const projection = harness.projection();
      expect(projection.runs.at(-1)?.status).toBe("completed");
      expect(projection.attempts[0]?.status).toBe("completed");
      expect(projection.nodes[0]?.status).toBe("completed");
      expect(projection.turnItems).toMatchObject([
        {
          type: "command_execution",
          title: "Provider signed out",
          output: "Provider signed out",
          status: "completed",
        },
      ]);
      expect(projection.providerTurns).toEqual([]);
      expect(projection.checkpoints).toEqual([]);
    }),
);

effectIt.effect("persists a failed sign-out without starting a provider turn", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "/logout",
      logoutFailure: "Could not stop all sessions for this provider. Try again.",
    });

    yield* harness.start;

    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    expect(harness.projection().runs.at(-1)?.status).toBe("failed");
    expect(harness.projection().turnItems).toMatchObject([
      {
        type: "error",
        title: "Provider sign-out failed",
        failure: {
          class: "permission_error",
          message: "Could not stop all sessions for this provider. Try again.",
        },
      },
    ]);
  }),
);

for (const previousMessages of [[], ["/compact", " /COMPACT "]]) {
  effectIt.effect(
    `rejects compaction without conversation context after ${previousMessages.length} prior compactions`,
    () =>
      Effect.gen(function* () {
        const harness = makeLocalCommandHarness({ text: "/compact", previousMessages });

        yield* harness.start;

        expect(harness.open).not.toHaveBeenCalled();
        expect(harness.tryHandlePromptCommand).not.toHaveBeenCalled();
        expect(harness.startRootRun).not.toHaveBeenCalled();
        expect(harness.projection().runs.at(-1)?.status).toBe("failed");
        expect(harness.projection().turnItems).toMatchObject([
          {
            type: "error",
            failure: {
              class: "validation_error",
              message: "There is nothing to compact yet. Send a message first.",
            },
          },
        ]);
      }),
  );
}

effectIt.effect.each(["handing-off", "in-terminal"] as const)(
  "refuses provider startup while the chat is %s",
  (phase) => {
    const threadId = ThreadId.make(`terminal-start-${phase}`);
    const projection = {
      thread: { id: threadId, worktreePath: null },
    } as unknown as OrchestrationV2ThreadProjection;
    const dependencies = Layer.mergeAll(
      TerminalHandoffState.layer,
      Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
      Layer.mock(EventSink.EventSinkV2)({}),
      IdAllocator.layer,
      Layer.mock(GitWorkflow.GitWorkflowService)({}),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(ProviderAuthService.ProviderAuthService)({}),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadRecords: () => Effect.succeed(projection),
      }),
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        open: () => Effect.die("must not open a provider"),
      }),
      Layer.mock(RunExecutionService.RunExecutionServiceV2)({
        startRootRun: () => Effect.die("must not start a turn"),
      }),
      Layer.mock(RuntimePolicy.RuntimePolicyV2)({}),
    );
    const layer = ProviderTurnStart.layer.pipe(
      Layer.provide(BackgroundCompactionService.layer),
      Layer.provideMerge(dependencies),
      Layer.provide(NodeServices.layer),
    );
    return Effect.gen(function* () {
      const state = yield* TerminalHandoffState.TerminalHandoffState;
      const entered = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const handoff = yield* state
        .handoff(
          threadId,
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(finish))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      if (phase === "in-terminal") {
        yield* Deferred.succeed(finish, undefined);
        yield* Fiber.join(handoff);
      }
      const error = yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2)
        .start({ threadId, runId: RunId.make("run-terminal") })
        .pipe(Effect.flip);
      expect(error.message).toBe(
        phase === "in-terminal"
          ? "This chat is open in Terminal. Bring it back to send here."
          : "This chat is being handed to Terminal. Try again in a moment.",
      );
      if (phase === "handing-off") {
        yield* Deferred.succeed(finish, undefined);
        yield* Fiber.join(handoff);
      }
    }).pipe(Effect.provide(layer));
  },
);

effectIt.effect("includes a refused wake's child result with the next provider input", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({
      text: "Continue the review",
      failReadsAfterRunning: true,
    });
    const projection = harness.projection();
    const run = projection.runs.at(-1)!;
    const id = NodeId.make("carried-result");
    harness.setProjection({
      ...projection,
      subagents: [
        {
          id,
          threadId: run.threadId,
          runId: run.id,
          parentNodeId: run.rootNodeId!,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: run.providerInstanceId,
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Read the source",
          title: null,
          model: null,
          status: "failed",
          result: "Recovered findings",
          startedAt: null,
          completedAt: run.requestedAt,
          updatedAt: run.requestedAt,
          completionDelivery: { state: "pending", observedByRunId: null, withNextTurn: true },
        },
      ],
    });
    yield* harness.start;
    const input = harness.startRootRun.mock.calls[0]?.[0];
    expect(input?.message.text).toContain("Recovered findings\n\nContinue the review");
    expect(input?.message.requestLength).toBe("Continue the review".length);
    expect(input?.run.carriedTaskIds).toEqual([id]);
    expect(harness.projection().messages.at(-1)?.text).toBe("Continue the review");
  }),
);

effectIt.effect(
  "a turn the provider starts itself leaves what is told once for the next prompt",
  () =>
    Effect.gen(function* () {
      const chatControls = ChatControls.make().store;
      const harness = makeLocalCommandHarness({
        text: "Background task completed.",
        failReadsAfterRunning: true,
        chatControls,
      });
      const projection = harness.projection();
      const run = projection.runs.at(-1)!;
      const threadId = projection.thread.id;
      harness.setProjection({
        ...projection,
        thread: { ...projection.thread, activeProviderThreadId: projection.providerThreads[0]!.id },
        messages: projection.messages.map((message) => ({
          ...message,
          createdBy: "agent" as const,
          creationSource: "provider" as const,
        })),
        subagents: [
          {
            id: NodeId.make("saved-result"),
            threadId,
            runId: run.id,
            parentNodeId: run.rootNodeId!,
            origin: "app_owned",
            createdBy: "agent",
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: run.providerInstanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Read the source",
            title: null,
            model: null,
            status: "completed",
            result: "Saved findings",
            startedAt: null,
            completedAt: run.requestedAt,
            updatedAt: run.requestedAt,
            completionDelivery: { state: "pending", observedByRunId: null, withNextTurn: true },
          },
        ],
      });
      yield* chatControls.command({ action: "subagents", threadId, enabled: false });
      yield* harness.start;
      const input = harness.startRootRun.mock.calls[0]?.[0];
      expect(input?.message.text).toBe("Background task completed.");
      // The run's end would mark carried results as read.
      expect(input?.run.carriedTaskIds).toBeUndefined();
      expect(chatControls.consumeSubagentNotice(threadId, true)).toBe(true);
    }),
);

effectIt.effect.each(["/compact", "/review the last commit"])(
  "a command (%s) reaches the agent as typed, and what is told once waits for the next prompt",
  (text) =>
    Effect.gen(function* () {
      const chatControls = ChatControls.make().store;
      const harness = makeLocalCommandHarness({
        text,
        previousMessages: ["Fix the header"],
        failReadsAfterRunning: true,
        notAnAccountCommand: true,
        chatControls,
      });
      const projection = harness.projection();
      const run = projection.runs.at(-1)!;
      const threadId = projection.thread.id;
      harness.setProjection({
        ...projection,
        thread: { ...projection.thread, activeProviderThreadId: projection.providerThreads[0]!.id },
        subagents: [
          {
            id: NodeId.make("saved-result"),
            threadId,
            runId: run.id,
            parentNodeId: run.rootNodeId!,
            origin: "app_owned",
            createdBy: "agent",
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: run.providerInstanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Read the source",
            title: null,
            model: null,
            status: "completed",
            result: "Saved findings",
            startedAt: null,
            completedAt: run.requestedAt,
            updatedAt: run.requestedAt,
            completionDelivery: { state: "pending", observedByRunId: null, withNextTurn: true },
          },
        ],
      });
      yield* chatControls.command({ action: "subagents", threadId, enabled: false });
      yield* harness.start;
      const input = harness.startRootRun.mock.calls[0]?.[0];
      expect(input?.message.text).toBe(text);
      expect(input?.run.carriedTaskIds).toBeUndefined();
      expect(chatControls.consumeSubagentNotice(threadId, true)).toBe(true);
    }),
);

effectIt.effect.each([
  "lost",
  "saved",
  "answered",
  "second restart",
  "replacement lost",
  "replacement saved",
  "Codex lost",
  "Codex saved",
  "sent now lost",
  "unclear",
  "never asked",
] as const)(
  "a restart checks whether a turn that looked running reached its provider (%s)",
  (state) =>
    Effect.gen(function* () {
      const codex = state.startsWith("Codex");
      // A message that restarted the turn comes back with the words of the continuation.
      const sentNow = state === "sent now lost";
      const continuation = codex
        ? "Continue where you left off."
        : sentNow
          ? "Sent while you were working, possibly unread:\nCheck this map\n\nContinue the task"
          : "Continue the task";
      const inputs: string[] = [];
      const harness = makeLocalCommandHarness({
        text: continuation,
        driver: ProviderDriverKind.make(codex ? "codex" : "grok"),
        failReadsAfterRunning: !codex,
        ...(state === "never asked"
          ? {}
          : {
              hasRestartPrompt: () =>
                Effect.succeed(state === "unclear" ? undefined : state.endsWith("saved")),
            }),
        startTurn: (turn) =>
          Effect.sync(() => {
            if (turn.restartContinuationOfRunId === undefined) inputs.push(turn.message.text);
          }),
      });
      const projection = harness.projection();
      const run = projection.runs[0]!;
      const thread = projection.providerThreads[0]!;
      const original = {
        ...run,
        id: RunId.make("interrupted"),
        ordinal: 1,
        status: "cancelled" as const,
        activeAttemptId: RunAttemptId.make("interrupted-attempt"),
        userMessageId: MessageId.make("interrupted-message"),
        startedAt: run.requestedAt,
        completedAt: run.requestedAt,
      };
      const interrupted = {
        ...original,
        id: RunId.make("cut-again"),
        activeAttemptId: RunAttemptId.make("replacement-attempt"),
        userMessageId: MessageId.make("cut-again-message"),
        ordinal: 2,
        restartContinuationOfRunId: original.id,
      };
      // Either the original run or its replacement was cut before a provider turn existed.
      const admitted = state.startsWith("replacement") ? interrupted : original;
      const attempts = admitted === original ? [original] : [original, interrupted];
      const earlier =
        state === "second restart"
          ? [original, { ...interrupted, activeAttemptId: null }]
          : attempts;
      const request = {
        ...projection.messages[0]!,
        id: original.userMessageId,
        runId: original.id,
        text: "Check this map",
        attachments: [
          {
            type: "image" as const,
            id: "map",
            name: "map.png",
            mimeType: "image/png",
            sizeBytes: 35,
          },
        ],
      };
      const turnId = ProviderTurnId.make("turn:interrupted");
      harness.setProjection({
        ...projection,
        providerThreads: [
          {
            ...thread,
            status: "idle",
            nativeThreadRef: { driver: thread.driver, nativeId: "saved", strength: "strong" },
          },
        ],
        runs: [...earlier, { ...run, ordinal: 3, restartContinuationOfRunId: earlier.at(-1)!.id }],
        messages: [request, ...projection.messages],
        attempts: [
          ...attempts.map((source) => ({
            ...projection.attempts[0]!,
            id: source.activeAttemptId,
            runId: source.id,
            status: "cancelled" as const,
            ...(sentNow ? { reason: "steering_restart" as const } : {}),
            nativeThreadId: "saved",
          })),
          ...projection.attempts,
        ],
        providerTurns: [
          {
            id: turnId,
            providerThreadId: thread.id,
            runAttemptId: admitted.activeAttemptId,
            nodeId: run.rootNodeId!,
            nativeTurnRef: null,
            ordinal: 1,
            status: "cancelled",
            startedAt: run.requestedAt,
            completedAt: run.requestedAt,
          },
        ],
        turnItems:
          state === "answered"
            ? [
                {
                  id: TurnItemId.make("reply"),
                  threadId: run.threadId,
                  runId: original.id,
                  nodeId: original.rootNodeId,
                  providerThreadId: thread.id,
                  providerTurnId: turnId,
                  type: "assistant_message",
                  messageId: MessageId.make("answer"),
                  text: "On it",
                  status: "completed",
                  streaming: false,
                  title: null,
                  parentItemId: null,
                  nativeItemRef: null,
                  ordinal: 1,
                  startedAt: run.requestedAt,
                  completedAt: run.requestedAt,
                  updatedAt: run.requestedAt,
                },
              ]
            : [],
      });
      yield* harness.start;
      const start = harness.startRootRun.mock.calls[0]![0];
      const sent = start.message;
      // Nobody can tell whether it arrived: the agent gets it with a word about that.
      const unclear = state === "unclear" || state === "never asked";
      const lost = unclear || (!sentNow && (state.endsWith("lost") || state === "second restart"));
      expect(sent.text.includes("may not have reached you")).toBe(unclear);
      expect(sent.text.match(/Check this map/g) ?? []).toHaveLength(lost || sentNow ? 1 : 0);
      expect(sent.attachments).toEqual(lost ? request.attachments : []);
      expect(sent.text).toContain(continuation);
      if (codex) {
        yield* start.session.startTurn({
          threadId: start.appThread.id,
          runId: start.run.id,
          restartContinuationOfRunId: original.id,
          message: sent,
        } as ProviderAdapter.ProviderAdapterV2TurnInput);
        expect(inputs).toEqual(lost ? [sent.text] : []);
      }
    }),
);

effectIt.effect.each(["dropped", "retried"] as const)(
  "continuing a %s wake sends its child result once",
  (kind) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "Continue", failReadsAfterRunning: true });
      const projection = harness.projection();
      const run = projection.runs.at(-1)!;
      const taskId = NodeId.make("dropped-result");
      const lead: OrchestrationV2ThreadProjection["runs"][number] = {
        ...run,
        id: RunId.make("lead"),
        ordinal: 0,
        status: "completed",
        activeAttemptId: RunAttemptId.make("lead-attempt"),
        userMessageId: MessageId.make("lead-message"),
      };
      const task: OrchestrationV2ThreadProjection["subagents"][number] = {
        id: taskId,
        threadId: run.threadId,
        runId: lead.id,
        parentNodeId: run.rootNodeId!,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: run.providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Read the source",
        title: null,
        model: null,
        status: "completed",
        result: "Findings of the child",
        startedAt: null,
        completedAt: run.requestedAt,
        updatedAt: run.requestedAt,
        completionDelivery: { state: "pending", observedByRunId: null, withNextTurn: true },
      };
      const wake: OrchestrationV2ThreadProjection["runs"][number] = {
        ...run,
        id: RunId.make("dropped-wake"),
        ordinal: 1,
        status: "failed",
        activeAttemptId: RunAttemptId.make("dropped-wake-attempt"),
        userMessageId: MessageId.make("dropped-wake-message"),
      };
      const wakeMessage = {
        ...projection.messages[0]!,
        id: wake.userMessageId,
        runId: wake.id,
        createdBy: "agent" as const,
        creationSource: "server" as const,
        delegatedCompletion: { parentRunId: lead.id, generation: 1, taskIds: [taskId] },
        text: delegatedCompletionWakeDetail([taskId], [task]),
      };
      const retry = providerRetryCommand(wake, [], { runId: wake.id, message: wakeMessage });
      const continuation =
        kind === "dropped"
          ? { ...run, promptRecoveryOfRunId: wake.id }
          : {
              ...run,
              providerRetryContinuationOfRunId: wake.id,
              carriesRequestOfRunId: retry.carriesRequestOfRunId,
            };
      harness.setProjection({
        ...projection,
        runs: [lead, wake, continuation],
        messages: [
          wakeMessage,
          ...projection.messages.map((message) =>
            kind === "retried" && message.id === run.userMessageId
              ? { ...message, text: retry.text }
              : message,
          ),
        ],
        subagents: [task],
      });
      yield* harness.start;
      const input = harness.startRootRun.mock.calls[0]?.[0];
      expect(input?.message.text.match(/Findings of the child/g)).toHaveLength(1);
      // The turn still owns the result, so its end marks it as read.
      expect(input?.run.carriedTaskIds).toEqual([taskId]);
    }),
);

effectIt.effect("a result the turn just before already told is not told again", () =>
  Effect.gen(function* () {
    const harness = makeLocalCommandHarness({ text: "Next wake", failReadsAfterRunning: true });
    const projection = harness.projection();
    const run = projection.runs.at(-1)!;
    const result = (id: string): OrchestrationV2ThreadProjection["subagents"][number] => ({
      id: NodeId.make(id),
      threadId: run.threadId,
      runId: run.id,
      parentNodeId: run.rootNodeId!,
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: run.providerInstanceId,
      providerThreadId: null,
      childThreadId: null,
      nativeTaskRef: null,
      prompt: "Read the source",
      title: null,
      model: null,
      status: "completed",
      result: `Findings of ${id}`,
      startedAt: null,
      completedAt: run.requestedAt,
      updatedAt: run.requestedAt,
      completionDelivery: { state: "pending", observedByRunId: null, withNextTurn: true },
    });
    const earlier = (ordinal: number, status: "completed" | "failed", taskId: string) => ({
      ...run,
      id: RunId.make(`earlier-${ordinal}`),
      ordinal,
      status,
      activeAttemptId: RunAttemptId.make(`earlier-${ordinal}-attempt`),
      userMessageId: MessageId.make(`earlier-${ordinal}-message`),
      carriedTaskIds: [NodeId.make(taskId)],
    });
    // Neither result is marked as read yet: the end of the turn before is still being handled.
    harness.setProjection({
      ...projection,
      runs: [
        { ...earlier(run.ordinal - 2, "failed", "unread"), providerThreadId: null },
        earlier(run.ordinal - 1, "completed", "told"),
        run,
      ],
      subagents: [result("told"), result("unread")],
    });
    yield* harness.start;
    const input = harness.startRootRun.mock.calls[0]?.[0];
    expect(input?.message.text).not.toContain("Findings of told");
    expect(input?.message.text).toContain("Findings of unread");
    expect(input?.run.carriedTaskIds).toEqual([NodeId.make("unread")]);
  }),
);

effectIt.effect("projects the debug workflow only for the provider turn", () =>
  Effect.gen(function* () {
    const debug = expandDebugCommand("/debug stale phone");
    const harness = makeLocalCommandHarness({ text: debug.text, failReadsAfterRunning: true });
    const projection = harness.projection();
    harness.setProjection({
      ...projection,
      messages: projection.messages.map((message) => ({ ...message, context: debug.context! })),
    });
    yield* harness.start;
    const text = harness.startRootRun.mock.calls[0]?.[0].message.text;
    expect(text).toContain("stale phone");
    expect(text?.match(/Debug workflow:/g)).toHaveLength(1);
    expect(text).toContain("Reproduce it now, then pick Done");
    expect(harness.projection().messages[0]?.text).toBe(debug.text);
    expect(JSON.stringify(harness.projection().messages[0])).not.toContain("hypotheses");
  }),
);

effectIt.effect("rejects oversized citation expansion before provider startup", () =>
  Effect.gen(function* () {
    const excerpt = "\u0001".repeat(8_000);
    const citation = serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("thread"),
      messageId: MessageId.make("assistant"),
      text: excerpt,
      start: 0,
      end: excerpt.length,
      prefix: "",
      suffix: "",
    });
    const text = `${"x".repeat(80_000)}${citation}`;
    expect(text.length).toBeLessThan(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
    expect(expandAssistantCitationsForProvider(text).length).toBeGreaterThan(
      PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
    );
    const harness = makeLocalCommandHarness({ text });

    yield* harness.start;

    expect(harness.open).not.toHaveBeenCalled();
    expect(harness.startRootRun).not.toHaveBeenCalled();
    const projection = harness.projection();
    expect(projection.runs.at(-1)?.status).toBe("failed");
    expect(projection.turnItems).toMatchObject([
      {
        type: "error",
        failure: { class: "validation_error", message: expect.stringContaining("120,000") },
      },
    ]);
    expect(projection.messages[0]?.text).toBe(text);
  }),
);

effectIt.effect("a start cut before it reached the agent keeps what is told once", () =>
  Effect.gen(function* () {
    const chatControls = ChatControls.make().store;
    const harness = makeLocalCommandHarness({
      text: "Continue.",
      failReadsAfterRunning: true,
      chatControls,
    });
    const projection = harness.projection();
    harness.setProjection({
      ...projection,
      thread: { ...projection.thread, activeProviderThreadId: projection.providerThreads[0]!.id },
    });
    const threadId = projection.thread.id;
    yield* chatControls.command({ action: "subagents", threadId, enabled: false });
    harness.startRootRun.mockImplementation(() => Effect.interrupt);
    yield* Effect.exit(harness.start);
    expect(harness.startRootRun.mock.calls[0]?.[0].message.text).toContain("Subagents");
    expect(chatControls.consumeSubagentNotice(threadId, true)).toBe(true);
  }),
);

effectIt.effect("sends one back-on notice after turning subagents off and on", () =>
  Effect.gen(function* () {
    const chatControls = ChatControls.make().store;
    const harness = makeLocalCommandHarness({
      text: "Continue.",
      failReadsAfterRunning: true,
      chatControls,
    });
    const projection = harness.projection();
    harness.setProjection({
      ...projection,
      thread: { ...projection.thread, activeProviderThreadId: projection.providerThreads[0]!.id },
    });
    const threadId = projection.thread.id;
    yield* chatControls.command({ action: "subagents", threadId, enabled: false });
    expect(chatControls.consumeSubagentNotice(threadId, true)).toBe(true);
    yield* chatControls.command({ action: "subagents", threadId, enabled: true });
    yield* harness.start;
    expect(harness.startRootRun.mock.calls[0]?.[0].message.text).toBe(
      "Subagents are back on for this chat.\nContinue.",
    );
    expect(chatControls.consumeSubagentNotice(threadId, true)).toBe(false);
  }),
);

effectIt.effect.each([true, false])(
  "team board notes of a prompt the agent dropped (%s) are owed again",
  (dropped) =>
    Effect.gen(function* () {
      const told: Array<string> = [];
      const notes: Array<string> = [];
      const harness = makeLocalCommandHarness({
        text: "Continue",
        failReadsAfterRunning: true,
        startTurn: (turn) => Effect.sync(() => void told.push(turn.message.text)),
        teamBoard: Layer.succeed(TeamBoard.TeamBoard, {
          needsGuidance: () => false,
          needsLeadGuidance: () => false,
          reserveNotices: () => ({
            text: "Sol asked you",
            notices: [],
            finish: (accepted) => Effect.sync(() => void notes.push(`finish ${accepted}`)),
            takeBack: Effect.sync(() => void notes.push("taken back")),
          }),
        } satisfies Partial<
          TeamBoard.TeamBoard["Service"]
        > as unknown as TeamBoard.TeamBoard["Service"]),
      });
      yield* harness.start;
      const run = harness.startRootRun.mock.calls[0]![0];
      yield* run.session.startTurn({
        threadId: run.appThread.id,
        runId: run.run.id,
        message: run.message,
      } as ProviderAdapter.ProviderAdapterV2TurnInput);
      expect(told).toEqual(["Sol asked you\n\nContinue"]);
      yield* run.settleInlinePromptDelivery!(dropped);
      expect(notes).toEqual(["finish true", ...(dropped ? ["taken back"] : [])]);
    }),
);

effectIt.effect("keeps the native restart input and leaves the board notice pending", () =>
  Effect.gen(function* () {
    const from = RunId.make("interrupted-run");
    const input = {
      threadId: ThreadId.make("sibling-chat"),
      runId: RunId.make("continuation"),
      message: { text: "Continue", createdBy: "user", creationSource: "web" } as const,
    };
    const acknowledgements: boolean[] = [];
    const board = {
      reserveNotices: () => ({
        text: "Pending board notice",
        notices: [],
        finish: (received: boolean) =>
          Effect.sync(() => {
            acknowledgements.push(received);
          }),
        takeBack: Effect.void,
      }),
    };
    const resumed = yield* ProviderTurnStart.startTurnWithBoardNotices(
      { ...input, restartContinuationOfRunId: from },
      Effect.succeed,
      board,
    );
    expect(resumed.restartContinuationOfRunId).toBe(from);
    expect(resumed.message.text).toBe("Continue");
    // The provider woke itself (a background command ended): it never reads this prompt.
    const woken = yield* ProviderTurnStart.startTurnWithBoardNotices(
      { ...input, message: { text: "Done", createdBy: "agent", creationSource: "provider" } },
      Effect.succeed,
      board,
    );
    expect(woken.message.text).toBe("Done");
    expect(acknowledgements).toEqual([]);
    const prompted = yield* ProviderTurnStart.startTurnWithBoardNotices(
      input,
      Effect.succeed,
      board,
    );
    expect(prompted.message.text).toBe("Pending board notice\n\nContinue");
    expect(acknowledgements).toEqual([true]);
    // Text before a command would turn it into ordinary words.
    const command = yield* ProviderTurnStart.startTurnWithBoardNotices(
      { ...input, message: { ...input.message, text: "/review the last commit" } },
      Effect.succeed,
      board,
    );
    expect(command.message.text).toBe("/review the last commit");
    expect(acknowledgements).toEqual([true]);
  }),
);

effectIt.effect(
  "a stale start for a finished run does not return an active run's linked steer notes",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({ text: "Old turn" });
      const projection = harness.projection();
      const finishedRun = projection.runs[0]!;
      const activeRunId = RunId.make("run:active-now");
      const steerId = MessageId.make("steer:in-flight");
      harness.setProjection({
        ...projection,
        thread: {
          ...projection.thread,
          linkedSteerNotes: [
            {
              runId: activeRunId,
              steerId,
              receipts: [{ linkId: CommandId.make("link:1"), key: "peer-v1" }],
            },
          ],
        },
        runs: [{ ...finishedRun, status: "completed", completedAt: finishedRun.requestedAt }],
      });
      yield* harness.start;
      expect(harness.returnThreadLink).not.toHaveBeenCalled();
    }),
);

effectIt.effect(
  "a steering_restart on the same run returns unread linked steer notes from the superseded attempt",
  () =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Switch model and steer",
        failReadsAfterRunning: true,
      });
      const projection = harness.projection();
      const run = projection.runs[0]!;
      const steerId = MessageId.make("steer:superseded");
      const receipt = { linkId: CommandId.make("link:1"), key: "peer-v1" };
      harness.setProjection({
        ...projection,
        thread: {
          ...projection.thread,
          linkedSteerNotes: [{ runId: run.id, steerId, receipts: [receipt] }],
        },
        attempts: projection.attempts.map((a) => ({ ...a, reason: "steering_restart" as const })),
      });
      yield* harness.start;
      expect(harness.returnThreadLink).toHaveBeenCalledWith({
        threadId: projection.thread.id,
        messageId: steerId,
        settleSteer: steerId,
        receipts: [receipt],
      });
    }),
);

effectIt.effect(
  "cut linked-peer or server-wake steers and carried subagent results do not widen requestLength for skill dispatch",
  () =>
    Effect.gen(function* () {
      const makeCutSetup = (options: {
        readonly currentText: string;
        readonly currentLinkedPeer?: {
          readonly linkId: CommandId;
          readonly title: string;
          readonly providerInstanceId: ProviderInstanceId;
          readonly remote: true;
        };
        readonly cutSteer: {
          readonly text: string;
          readonly createdBy: "user" | "agent";
          readonly creationSource: "web" | "mcp" | "server";
          readonly linkedPeer?: {
            readonly linkId: CommandId;
            readonly title: string;
            readonly providerInstanceId: ProviderInstanceId;
            readonly remote: true;
          };
        };
        readonly carriedSubagentResult?: string;
      }) => {
        const harness = makeLocalCommandHarness({
          text: options.currentText,
          failReadsAfterRunning: true,
        });
        const projection = harness.projection();
        const currentRun = projection.runs[0]!;
        const currentProviderThread = projection.providerThreads[0]!;
        const prevRunId = RunId.make("run:interrupted-cut");
        const prevAttemptId = RunAttemptId.make("attempt:interrupted-cut");
        const prevMessageId = MessageId.make("msg:interrupted-cut");
        const steerMessageId = MessageId.make("msg:cut-steer");
        const prevRun: OrchestrationV2ThreadProjection["runs"][number] = {
          ...currentRun,
          id: prevRunId,
          ordinal: currentRun.ordinal - 1,
          userMessageId: prevMessageId,
          rootNodeId: NodeId.make("root:interrupted-cut"),
          activeAttemptId: prevAttemptId,
          status: "interrupted",
          startedAt: currentRun.requestedAt,
          completedAt: currentRun.requestedAt,
        };
        const prevPromptItem: OrchestrationV2ThreadProjection["turnItems"][number] = {
          id: TurnItemId.make("item:prev-prompt"),
          threadId: projection.thread.id,
          runId: prevRunId,
          providerThreadId: currentProviderThread.id,
          nodeId: prevRun.rootNodeId!,
          providerTurnId: ProviderTurnId.make("pturn:interrupted-cut"),
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 0,
          type: "user_message",
          messageId: prevMessageId,
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
          status: "completed",
          text: "Initial task",
          attachments: [],
          startedAt: currentRun.requestedAt,
          completedAt: currentRun.requestedAt,
          updatedAt: currentRun.requestedAt,
        };
        const prevTurnItem: OrchestrationV2ThreadProjection["turnItems"][number] = {
          id: TurnItemId.make("item:cut-steer"),
          threadId: projection.thread.id,
          runId: prevRunId,
          providerThreadId: currentProviderThread.id,
          nodeId: prevRun.rootNodeId!,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: 1,
          type: "user_message",
          messageId: steerMessageId,
          createdBy: options.cutSteer.createdBy,
          creationSource: options.cutSteer.creationSource,
          ...(options.cutSteer.linkedPeer === undefined
            ? {}
            : { linkedPeer: options.cutSteer.linkedPeer }),
          inputIntent: "steer",
          status: "cancelled",
          text: options.cutSteer.text,
          attachments: [],
          startedAt: currentRun.requestedAt,
          completedAt: currentRun.requestedAt,
          updatedAt: currentRun.requestedAt,
        };
        const prevAttempt: OrchestrationV2ThreadProjection["attempts"][number] = {
          ...projection.attempts[0]!,
          id: prevAttemptId,
          runId: prevRunId,
          providerThreadId: currentProviderThread.id,
          nativeThreadId: "native-cut-thread",
          status: "interrupted",
          startedAt: currentRun.requestedAt,
          completedAt: currentRun.requestedAt,
        };
        harness.setProjection({
          ...projection,
          thread: {
            ...projection.thread,
            activeProviderThreadId: currentProviderThread.id,
            ...(options.currentLinkedPeer === undefined
              ? {}
              : {
                  threadLinks: [
                    {
                      id: options.currentLinkedPeer.linkId,
                      anchorThreadId: projection.thread.id,
                      memberIds: [projection.thread.id],
                      workspace: { ownerThreadId: null, directory: null },
                      waking: "unlimited" as const,
                    },
                  ],
                }),
          },
          providerThreads: [
            {
              ...currentProviderThread,
              firstRunOrdinal: prevRun.ordinal,
              lastRunOrdinal: currentRun.ordinal,
              nativeThreadRef: {
                driver: currentProviderThread.driver,
                nativeId: "native-cut-thread",
                strength: "strong",
              },
            },
          ],
          attempts: [prevAttempt, ...projection.attempts],
          providerTurns: [
            ...projection.providerTurns,
            {
              id: ProviderTurnId.make("pturn:interrupted-cut"),
              runAttemptId: prevAttemptId,
              providerThreadId: currentProviderThread.id,
              nodeId: prevRun.rootNodeId!,
              nativeTurnRef: null,
              ordinal: 1,
              status: "interrupted",
              startedAt: currentRun.requestedAt,
              completedAt: currentRun.requestedAt,
            },
          ],
          runs: [prevRun, currentRun],
          messages: projection.messages.map((msg) =>
            options.currentLinkedPeer === undefined
              ? msg
              : {
                  ...msg,
                  createdBy: "agent" as const,
                  creationSource: "mcp" as const,
                  linkedPeer: options.currentLinkedPeer,
                },
          ),
          turnItems: [...projection.turnItems, prevPromptItem, prevTurnItem],
          subagents:
            options.carriedSubagentResult === undefined
              ? projection.subagents
              : [
                  {
                    id: NodeId.make("carried-subagent-cut"),
                    threadId: projection.thread.id,
                    runId: prevRunId,
                    parentNodeId: prevRun.rootNodeId!,
                    origin: "app_owned",
                    createdBy: "agent",
                    driver: ProviderDriverKind.make("codex"),
                    providerInstanceId: currentRun.providerInstanceId,
                    providerThreadId: null,
                    childThreadId: null,
                    nativeTaskRef: null,
                    prompt: "Check output",
                    title: null,
                    model: null,
                    status: "completed",
                    result: options.carriedSubagentResult,
                    startedAt: null,
                    completedAt: currentRun.requestedAt,
                    updatedAt: currentRun.requestedAt,
                    completionDelivery: {
                      state: "pending",
                      observedByRunId: null,
                      withNextTurn: true,
                    },
                  },
                ],
        });
        return harness;
      };

      const peer = {
        linkId: CommandId.make("link:remote-peer"),
        title: "Remote Peer",
        providerInstanceId: ProviderInstanceId.make("codex-personal"),
        remote: true as const,
      };

      // 1. Cut linked-peer steer mentioning $deploy replayed before a user turn
      const cutPeerHarness = makeCutSetup({
        currentText: "Continue",
        cutSteer: {
          text: "Please run $deploy now",
          createdBy: "agent",
          creationSource: "mcp",
          linkedPeer: peer,
        },
      });
      yield* cutPeerHarness.start;
      const cutPeerInput = cutPeerHarness.startRootRun.mock.calls[0]?.[0];
      expect(cutPeerInput?.message.text).toContain("Please run $deploy now");
      expect(cutPeerInput?.message.requestLength).toBe("Continue".length);

      // 1b. Cut server-wake steer mentioning $deploy replayed before a user turn
      const cutWakeHarness = makeCutSetup({
        currentText: "Continue",
        cutSteer: {
          text: "Monitor output saw $deploy",
          createdBy: "agent",
          creationSource: "server",
        },
      });
      yield* cutWakeHarness.start;
      const cutWakeInput = cutWakeHarness.startRootRun.mock.calls[0]?.[0];
      expect(cutWakeInput?.message.text).toContain("Monitor output saw $deploy");
      expect(cutWakeInput?.message.requestLength).toBe("Continue".length);

      // 2. Cut user steer replayed before a linked-peer turn mentioning $deploy
      const peerCurrentHarness = makeCutSetup({
        currentText: "Run $deploy right now",
        currentLinkedPeer: peer,
        cutSteer: {
          text: "check status",
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* peerCurrentHarness.start;
      const peerCurrentInput = peerCurrentHarness.startRootRun.mock.calls[0]?.[0];
      expect(peerCurrentInput?.message.text).toContain("Run $deploy right now");
      expect(peerCurrentInput?.message.requestLength).toBe(0);

      // 3. Cut user steer + carried subagent completion mentioning $deploy before a user turn
      const subagentHarness = makeCutSetup({
        currentText: "Continue",
        cutSteer: {
          text: "check status",
          createdBy: "user",
          creationSource: "web",
        },
        carriedSubagentResult: "Output mentioned $deploy",
      });
      yield* subagentHarness.start;
      const subagentInput = subagentHarness.startRootRun.mock.calls[0]?.[0];
      expect(subagentInput?.message.text).toContain("Output mentioned $deploy");
      expect(subagentInput?.message.requestLength).toBe("Continue".length);

      // 4. Cut user steer with a skill replayed before a plain user turn still covers the cut steer
      const userCutHarness = makeCutSetup({
        currentText: "and run tests",
        cutSteer: {
          text: "$review the diff",
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* userCutHarness.start;
      const userCutInput = userCutHarness.startRootRun.mock.calls[0]?.[0];
      expect(userCutInput?.message.text).toContain("$review the diff");
      expect(userCutInput?.message.requestLength).toBe(userCutInput?.message.text.length);
    }),
);
