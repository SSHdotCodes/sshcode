import { fromLinkedChat } from "@t3tools/provider-core/server/linkedPeerText";
import { onlyInAgentSession } from "./importedSession.ts";
import {
  attachedLinkTargets,
  linkedEditPrompt,
  linkedPeerPrompt,
  liveLinkById,
  linksOf,
  prepareThreadLinkAwareness,
  quietHistoryFrame,
  quietPeerPrompt,
} from "./ThreadLinks.ts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { appDurableJobs } from "../monitors/appMonitorCounts.ts";
import * as TeamBoard from "../teamBoard/TeamBoard.ts";
import type { NoticeDelivery } from "../teamBoard/TeamBoardMailbox.ts";
import { participatesInTeamBoard, TEAM_BOARD_TOOL } from "../teamBoard/model.ts";
import {
  currentAgentToolPolicyState,
  remoteLinkFileAccessForThread,
} from "../mcp/AgentToolPolicy.ts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { SUBAGENTS_OFF_USER_LINE, SUBAGENTS_ON_USER_LINE } from "@t3tools/shared/chatControls";
import {
  CommandId,
  isAgentToolEnabled,
  isOverviewThreadId,
  TerminalHandoffError,
  latestProviderTurnForAttempt,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  RunId,
  type NodeId,
  type TurnItemId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as ServerSettings from "../serverSettings.ts";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  makeRestoreMissingWorktree,
  type WorktreeThread,
  ThreadWorktreeRestore,
} from "../workspace/restoreMissingWorktree.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import {
  ProviderStorageRetry,
  repeatUntilStorageAvailable,
} from "../persistence/retrySqliteFull.ts";
import type * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as EventSink from "./EventSink.ts";
import {
  backgroundCompactionApplyReason,
  backgroundCompactionMatches,
  providerThreadUsageByRun,
  type PreparedBackgroundCompaction,
} from "./BackgroundCompaction.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as MediaLimitRecovery from "./MediaLimitRecoveryWorker.ts";
import { codexHistoryRefused } from "./codexRefusedHistory.ts";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffBudget,
  attachmentTokenAllowance,
  contextUsageForHandoff,
  handoffMessage,
  historicalMessage,
  latestNativeContextUsage,
  renderHandoffWorkspace,
  scaledHandoffTokenCap,
  UNKNOWN_CONTEXT_WINDOW,
} from "@t3tools/provider-core/server/handoffBudget";
import * as HandoffBriefService from "./HandoffBriefService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { deliverContextHandoffs } from "./ContextHandoffDelivery.ts";
import { nativeContextState } from "./nativeContextState.ts";
import { AGENT_WORK_ITEM_TYPES, withUnreadMessages } from "./MidTurnMessageReplay.ts";
import { wholeTurnStartHistory } from "./turnStartHistory.ts";
import {
  delegatedCompletionWakeDetail,
  isAgentSentMessage,
  isProviderStartedTurn,
  requestLength,
  resultsForNextTurn,
} from "./NotificationMailbox.ts";
import {
  expandedCitationInputError,
  isNativeMaintenanceCommand,
  isSignOutCommand,
} from "./CommandPolicy.ts";
import { workspaceSetupNotice } from "./workspacePreparation.ts";
import {
  endProviderStartItem,
  openProviderStartItem,
  SLOW_PROVIDER_START,
  slowProviderStartItem,
} from "./slowProviderStart.ts";
import { isSlashCommand } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { makeLeftOutNotices } from "../mcp/leftOutNotices.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ChatControls from "../sessionBoxes/chatControls.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import {
  isUnansweredStart,
  knownProviderFailureMessage,
  makeProviderFailure,
  providerAccountFailureReason,
  providerFailureRootCause,
} from "@t3tools/provider-core/server/failure";
import {
  makeReachesProvider,
  rememberLimitPreference,
  retryAfterProviderFailure,
} from "./ProviderRetry.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as TerminalHandoffState from "./TerminalHandoffState.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import {
  messageIdsWithoutNotes,
  continuesAccountMove,
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
  isBareRestartContinuePrompt,
  neverReachedProvider,
  restartCancelledBackgroundWorkNote,
} from "./RestartBackgroundNote.ts";

const isTerminalHandoffError = Schema.is(TerminalHandoffError);
const isWorkspaceMissing = Schema.is(ProviderWorkspaceMissingError);

export class ProviderTurnStartError extends Schema.TaggedError<ProviderTurnStartError>()(
  "ProviderTurnStartError",
  {
    runId: RunId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return isTerminalHandoffError(this.cause)
      ? this.cause.message
      : "The agent could not start this turn.";
  }
}

const isProviderTurnStartError = Schema.is(ProviderTurnStartError);

export function startTurnWithBoardNotices<
  Input extends Pick<
    ProviderAdapter.ProviderAdapterV2TurnInput,
    "threadId" | "runId" | "restartContinuationOfRunId"
  > & {
    readonly message: Pick<
      ProviderAdapter.ProviderAdapterV2TurnInput["message"],
      "text" | "createdBy" | "creationSource"
    >;
  },
  A,
  E,
  R,
>(
  input: Input,
  start: (input: Input) => Effect.Effect<A, E, R>,
  board: Pick<TeamBoard.TeamBoard["Service"], "reserveNotices">,
  /** Gets the notices that go out with this prompt, to take them back if it is never read. */
  onReserved?: (receipt: Pick<NoticeDelivery, "takeBack">) => void,
) {
  return Effect.uninterruptibleMask((restore) =>
    Effect.suspend(() => {
      // A native continuation can resume without sending a new prompt. Keep the
      // notice pending for a steer or authenticated tool result instead.
      // Text before a slash command would turn it into ordinary words.
      if (
        input.restartContinuationOfRunId !== undefined ||
        isProviderStartedTurn(input.message) ||
        isSlashCommand(input.message.text)
      )
        return restore(start(input));
      const receipt = board.reserveNotices(input.threadId, input.runId);
      if (receipt === undefined) return restore(start(input));
      onReserved?.(receipt);
      return restore(
        start({
          ...input,
          message: { ...input.message, text: `${receipt.text}\n\n${input.message.text}` },
        }),
      ).pipe(Effect.onExit((exit) => receipt.finish(Exit.isSuccess(exit))));
    }),
  );
}

/**
 * First-turn line for a subagent the user started themselves. The lead wrote no brief for
 * it, so its only route to background is the lead's chat. Provider input only: the chat
 * shows the task as the user typed it.
 */
export function userStartedSubagentNotice(
  thread: Pick<
    OrchestrationV2ThreadProjection["thread"],
    "lineage" | "createdBy" | "creationSource"
  >,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "startedAt">>,
  run: Pick<OrchestrationV2Run, "id" | "ordinal">,
): string | undefined {
  // Records written before lineage existed carry none; they are ordinary chats.
  const lineage = thread.lineage as
    | OrchestrationV2ThreadProjection["thread"]["lineage"]
    | undefined;
  if (
    lineage?.relationshipToParent !== "subagent" ||
    lineage.parentThreadId === null ||
    thread.createdBy !== "user" ||
    thread.creationSource === "provider" ||
    // Once only: a restart may continue a first run that never reached the provider.
    runs.some(
      (other) => other.id !== run.id && other.ordinal < run.ordinal && other.startedAt !== null,
    )
  ) {
    return undefined;
  }
  return `The user started this task from chat ${lineage.parentThreadId}. Read that chat with t3_thread_read when you need background.`;
}

export interface ProviderTurnStartServiceV2Shape {
  /**
   * Starts the run's provider turn. When `willRetry` is true, a session open
   * failure is returned so the caller can retry. Otherwise the run is settled
   * as failed. `attempt` counts these calls from 1: a program that also left
   * the second one unanswered is not tried again.
   */
  readonly start: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly willRetry?: boolean;
    readonly attempt?: number;
  }) => Effect.Effect<void, ProviderTurnStartError>;
  /**
   * Fails a run whose start is given up while it still waits to begin: the chat could not be
   * read, it is open in Terminal, or the turn before it could not be stopped. Leaves a run
   * that began or ended meanwhile as it is. Waits for storage, as nothing else ends the run.
   */
  readonly abandon: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly cause: unknown;
  }) => Effect.Effect<void, ProviderTurnStartError>;
}

export class ProviderTurnStartServiceV2 extends Context.Service<
  ProviderTurnStartServiceV2,
  ProviderTurnStartServiceV2Shape
>()("t3/orchestration-v2/ProviderTurnStartService/ProviderTurnStartServiceV2") {}

// Lives outside the layer: a closure built inside the turn-start scope would
// keep that scope's startup history alive for as long as the run runs.
const recentHistoryForRecovery = (
  projectionStore: ProjectionStore.ProjectionStoreV2Shape,
  threadId: ThreadId,
  messageId: string,
) =>
  projectionStore.getTimelinePage(threadId, { fromEnd: true, limit: 160, view: "activity" }).pipe(
    Effect.map((page) =>
      page.items.flatMap(({ item }) => {
        if (item.type === "error" || (item.type === "user_message" && item.messageId === messageId))
          return [];
        const history = handoffMessage(item);
        return history === null ? [] : [history];
      }),
    ),
  );

/**
 * The earlier runs a new session is told of as text. A turn a restart cut is one: the run that
 * goes on with it holds neither its message nor its work. What this run sends again itself is not.
 */
export function runsToRetell(
  run: OrchestrationV2Run,
  history: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
): ReadonlyArray<OrchestrationV2Run> {
  const sentAgain = new Set<RunId>();
  let sourceId = run.restartContinuationOfRunId;
  while (sourceId !== undefined && !sentAgain.has(sourceId)) {
    const source = history.runs.find((candidate) => candidate.id === sourceId);
    if (!source || !neverReachedProvider(source, history.attempts, history.providerTurns)) break;
    sentAgain.add(source.id);
    sourceId = source.restartContinuationOfRunId;
  }
  return ContextHandoffService.conversationRuns(history.runs).filter(
    (source) => source.ordinal < run.ordinal && !sentAgain.has(source.id),
  );
}

// How long a send waits for the outgoing model's brief before handing off without it.
const HANDOFF_BRIEF_WAIT_MS = 30_000;
const HANDOFF_GIT_STATUS_TIMEOUT = Duration.seconds(3);

const isProviderAdapterOpenSessionError = Schema.is(
  ProviderAdapter.ProviderAdapterOpenSessionError,
);

export const layer: Layer.Layer<
  ProviderTurnStartServiceV2,
  never,
  | BackgroundCompactionService.BackgroundCompactions
  | EventSink.EventSinkV2
  | ContextHandoffService.ContextHandoffServiceV2
  | IdAllocator.IdAllocatorV2
  | FileSystem.FileSystem
  | Path.Path
  | GitWorkflowService.GitWorkflowService
  | ProjectService.ProjectService
  | ProviderAuthService.ProviderAuthService
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | RunExecutionService.RunExecutionServiceV2
  | RuntimePolicy.RuntimePolicyV2
> = Layer.effect(
  ProviderTurnStartServiceV2,
  Effect.gen(function* () {
    const teamBoard = Option.getOrUndefined(yield* Effect.serviceOption(TeamBoard.TeamBoard));
    const chatControls = Option.getOrElse(
      yield* Effect.serviceOption(ChatControls.ChatControls),
      () => ChatControls.make().store,
    );

    const terminal = yield* Effect.serviceOption(TerminalHandoffState.TerminalHandoffState);
    const eventSink = yield* EventSink.EventSinkV2;
    const contextHandoffService = yield* ContextHandoffService.ContextHandoffServiceV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const path = yield* Path.Path;
    const worktrees = yield* Effect.serviceOption(ThreadWorktreeRestore);
    const restoreMissingWorktree = Option.isSome(worktrees)
      ? (thread: WorktreeThread) => worktrees.value.restore(thread, "turn-start")
      : yield* makeRestoreMissingWorktree;
    const worktreeRestores = yield* KeyedLock.make<string>();
    const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const providerAuth = yield* ProviderAuthService.ProviderAuthService;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    /**
     * Background work still open from earlier runs. A chat's first run has none before it, so a
     * new chat or subagent does not wait in line for a database read that can only answer "none".
     */
    const readInheritedBackgroundTurnItems: typeof projectionStore.getInheritedBackgroundTurnItems =
      (input) =>
        input.currentRunOrdinal <= 1
          ? Effect.succeed([])
          : projectionStore.getInheritedBackgroundTurnItems(input);
    // A turn can be on disk before its prompt reaches the native session. Only check
    // a silent cut, never repeat a request the agent already acted on. `lost` is false
    // when nothing can tell: the agent, which sees its own chat, is asked to look.
    const missingRestartRequest = Effect.fnUntraced(function* (
      run: OrchestrationV2Run,
      projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">,
      providerThread: OrchestrationV2ThreadProjection["providerThreads"][number],
      check: ProviderAdapter.ProviderAdapterV2SessionRuntime["hasRestartPrompt"],
    ) {
      const cut = new Set<RunId>();
      let source = run;
      let turn: OrchestrationV2ProviderTurn | undefined;
      while (source.restartContinuationOfRunId !== undefined) {
        const previous = projection.runs.find((r) => r.id === source.restartContinuationOfRunId);
        if (
          !previous ||
          previous.providerThreadId !== providerThread.id ||
          previous.status !== "cancelled" ||
          cut.has(previous.id)
        )
          return;
        cut.add(previous.id);
        source = previous;
        // A restart before admission sends the original request again. Check the first
        // turn that could have taken it, even when it belongs to a later run.
        const candidate = latestProviderTurnForAttempt(
          projection.providerTurns,
          source.activeAttemptId,
        );
        if (candidate && !candidate.promptDropped) turn = candidate;
      }
      if (turn?.status !== "cancelled") return;
      // A message that restarted the turn is a steer. The continuation already repeats it.
      if (
        projection.attempts.find((attempt) => attempt.id === source.activeAttemptId)?.reason ===
        "steering_restart"
      )
        return;
      const { messages, turnItems } = yield* projectionStore.getThreadRecords(
        run.threadId,
        ["messages", "turnItems"],
        {
          messageIds: [source.userMessageId],
          turnItemRunIds: [...cut],
          turnItemTypes: [
            ...AGENT_WORK_ITEM_TYPES,
            "assistant_message",
            "approval_request",
            "user_input_request",
          ],
        },
      );
      if (
        turnItems.some(
          (item) => item.providerTurnId != null && item.runId !== null && cut.has(item.runId),
        )
      )
        return;
      const request = messages.find((m) => m.id === source.userMessageId);
      if (
        !request ||
        (request.createdBy !== "user" && !isAgentSentMessage(request)) ||
        (!request.text.trim() && request.attachments.length === 0) ||
        isSlashCommand(request.text) ||
        fromLinkedChat(request)
      )
        return;
      const text = linkedPeerPrompt(
        request.linkedPeer,
        projectComposerContextForProvider({
          text: request.text,
          records: request.context?.records ?? [],
        }),
        request.senderThreadId,
        request.senderLabel,
      );
      const previous = projection.providerTurns.findLast(
        (candidate) =>
          candidate.providerThreadId === providerThread.id &&
          candidate.ordinal === turn.ordinal - 1 &&
          candidate.status === "completed",
      );
      const present = check
        ? yield* check({
            providerThread,
            turn,
            previousNativeTurnId: previous?.nativeTurnRef?.nativeId ?? undefined,
            text,
          }).pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
      return present === true
        ? undefined
        : { text, attachments: request.attachments, lost: present === false };
    });
    const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const mcpSessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
    const leftOutNotices = makeLeftOutNotices();
    const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
    const backgroundCompactions = yield* BackgroundCompactionService.BackgroundCompactions;
    const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const backgroundEnabled = Option.isNone(serverSettings)
      ? Effect.succeed(false)
      : serverSettings.value.getSettings.pipe(
          Effect.map((settings) => settings.backgroundCompactionEnabled),
          Effect.orElseSucceed(() => false),
        );
    const COMPACTION_SWITCHED = Symbol("COMPACTION_SWITCHED");
    /** The chat got another permission mode before its turn began: open in that one. */
    const MODE_CHANGED = Symbol("MODE_CHANGED");
    const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
    const reachesProvider = yield* makeReachesProvider;
    // Both only enrich a handoff; runtimes without them deliver it plain.
    const handoffBriefs = yield* Effect.serviceOption(HandoffBriefService.HandoffBriefService);
    const git = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);

    // These callbacks outlive startup while a run drains background work. Build
    // them outside start's scope so they cannot retain its full thread history.
    const makeRunControls = (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly attemptId: OrchestrationV2RunAttempt["id"];
      readonly providerThreadId: OrchestrationV2ProviderThread["id"];
      readonly runOrdinal: number;
      readonly inheritedBackgroundTurnItems: ReadonlyArray<ProjectionStore.InheritedBackgroundTurnItemRoute>;
    }) => {
      // Recheck ownership at every start and finalization boundary, including
      // after the provider opens. Read failures must reach the caller.
      const readAttemptState = () =>
        projectionStore.getRunAttemptState(input.threadId, input.runId);
      const isCurrentAttemptInStatus = (expectedStatus: OrchestrationV2Run["status"]) =>
        readAttemptState().pipe(
          Effect.map(
            (run) => run?.activeAttemptId === input.attemptId && run.status === expectedStatus,
          ),
        );
      return {
        isCurrentAttemptInStatus,
        readLatestProviderTurnOrdinal: (turn: {
          readonly threadId: ThreadId;
          readonly providerThreadId: OrchestrationV2ProviderThread["id"];
        }) =>
          projectionStore.getLatestProviderTurnOrdinal(turn.threadId, turn.providerThreadId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to read stored provider turn ordinal.", {
                threadId: turn.threadId,
                cause,
              }).pipe(Effect.as(0)),
            ),
          ),
        loadUnsettledWork: (
          threadId: ThreadId,
          nodeIds: ReadonlyArray<NodeId>,
          turnItemIds: ReadonlyArray<TurnItemId>,
        ) =>
          projectionStore
            .getThreadRecords(threadId, ["subagents", "nodes", "turnItems"], {
              nodeIds,
              subagentIds: nodeIds,
              turnItemIds,
              turnItemStatuses: ["pending", "running", "waiting"],
            })
            .pipe(
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () =>
                  Effect.succeed({ subagents: [], nodes: [], turnItems: [] }),
              }),
            ),
        loadInheritedBackgroundTurnItems: () =>
          readInheritedBackgroundTurnItems({
            threadId: input.threadId,
            currentProviderThreadId: input.providerThreadId,
            currentRunOrdinal: input.runOrdinal,
          }).pipe(Effect.catchCause(() => Effect.succeed(input.inheritedBackgroundTurnItems))),
        shouldStartProviderTurn: () => isCurrentAttemptInStatus("running"),
        shouldFinalizeRun: () =>
          readAttemptState().pipe(
            Effect.map(
              (run) =>
                run?.activeAttemptId === input.attemptId &&
                (run.status === "starting" || run.status === "running"),
            ),
          ),
        hasUnpairedRunInterruptRequest: () =>
          projectionStore
            .hasUnpairedRunInterruptRequest(
              input.threadId,
              idAllocator.derive.runSignalTurnItem({
                runId: input.runId,
                signal: "interrupt-request",
              }),
              idAllocator.derive.runSignalTurnItem({
                runId: input.runId,
                signal: "interrupt-result",
              }),
            )
            .pipe(Effect.catchCause(() => Effect.succeed(false))),
      };
    };

    const makeTerminalGuardedSession = (
      state: TerminalHandoffState.TerminalHandoffState["Service"],
      session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
    ): ProviderAdapter.ProviderAdapterV2SessionRuntime => {
      const start = (input: ProviderAdapter.ProviderAdapterV2TurnInput, compact = false) =>
        state
          .withStart(
            input.threadId,
            compact ? session.compactThread!(input) : session.startTurn(input),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: session.driver,
                  threadId: input.threadId,
                  providerThreadId: input.providerThread.id,
                  runId: input.runId,
                  cause,
                }),
            ),
          );
      return {
        ...session,
        startTurn: (input) => start(input),
        ...(session.compactThread === undefined
          ? {}
          : {
              compactThread: (input: ProviderAdapter.ProviderAdapterV2TurnInput) =>
                start(input, true),
            }),
      };
    };

    const makeDeliverySession = (
      session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
      startWithHandoffs: (
        input: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>[0],
        compact?: boolean,
      ) => ReturnType<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>,
    ) => {
      let deliver: typeof startWithHandoffs | undefined = startWithHandoffs;
      const start = (
        input: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>[0],
        compact = false,
      ) =>
        Effect.suspend(() => {
          if (deliver !== undefined) return deliver(input, compact);
          return compact && session.compactThread !== undefined
            ? session.compactThread(input)
            : session.startTurn(input);
        }).pipe(
          // Only startup needs the handoff history. The event worker keeps this
          // session alive afterward, including when background work remains.
          Effect.ensuring(
            Effect.sync(() => {
              deliver = undefined;
            }),
          ),
        );
      return {
        ...session,
        startTurn: (input: Parameters<typeof session.startTurn>[0]) => start(input),
        ...(session.compactThread === undefined
          ? {}
          : {
              compactThread: (input: Parameters<typeof session.startTurn>[0]) => start(input, true),
            }),
      };
    };

    const makeInlinePromptSettlement = () => {
      let onSettled: ((promptDropped: boolean) => Effect.Effect<void>) | undefined;
      return {
        register: (settle: NonNullable<typeof onSettled>) => {
          onSettled = settle;
        },
        settle: (promptDropped: boolean) =>
          Effect.suspend(() => {
            const callback = onSettled;
            onSettled = undefined;
            return callback?.(promptDropped) ?? Effect.void;
          }),
      };
    };

    /** What a prompt tells only once is put back when the agent never took that prompt. */
    const makeOnceTold = (putBack: () => void) => {
      let pending: typeof putBack | undefined = putBack;
      let asked = false;
      const untold = Effect.sync(() => {
        pending?.();
        pending = undefined;
      });
      return {
        session: (
          session: ProviderAdapter.ProviderAdapterV2SessionRuntime,
        ): ProviderAdapter.ProviderAdapterV2SessionRuntime => ({
          ...session,
          startTurn: (turnInput) => {
            asked = true;
            return session
              .startTurn(turnInput)
              .pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? untold : Effect.void)));
          },
        }),
        /** A start cut before it asked the agent. */
        start: <E>(start: Effect.Effect<void, E>) =>
          start.pipe(
            Effect.onExit((exit) => (Exit.isFailure(exit) && !asked ? untold : Effect.void)),
          ),
        settle: (promptDropped: boolean) => (promptDropped ? untold : Effect.void),
      };
    };

    const persistHandoffDelivery =
      (
        run: Pick<OrchestrationV2Run, "id" | "threadId" | "providerInstanceId">,
        retryHandoffId: OrchestrationV2ContextHandoff["id"] | undefined,
      ) =>
      (handoff: OrchestrationV2ContextHandoff) =>
        Effect.gen(function* () {
          const updatedAt = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
                type: "context-handoff.updated",
                threadId: run.threadId,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: updatedAt,
                payload: {
                  ...handoff,
                  // A missed-run delta is rebuilt from history on the next attempt.
                  ...(handoff.delivery === undefined && handoff.id === retryHandoffId
                    ? { status: "superseded" as const }
                    : {}),
                  updatedAt,
                },
              },
            ],
          });
        });

    const restoreUnsentHandoffs = <E>(runId: RunId, unsent: Effect.Effect<void, E>) =>
      unsent.pipe(
        Effect.catchCause(() =>
          Effect.logWarning("Failed to restore unsent context handoffs", { runId }),
        ),
      );

    const makeInlinePromptWrites = Effect.fnUntraced(function* (restore: Effect.Effect<void>) {
      const writes = yield* Semaphore.make(1);
      let promptDropped = false;
      return {
        settle: (dropped: boolean) =>
          writes.withPermits(1)(
            Effect.suspend(() => {
              promptDropped = dropped;
              return dropped ? restore : Effect.void;
            }),
          ),
        markAccepted: (write: Effect.Effect<void>) =>
          writes.withPermits(1)(Effect.suspend(() => (promptDropped ? Effect.void : write))),
      };
    });

    /**
     * Stores the messages a Stop cut before the agent read them: told with the prompt of
     * `toldByRunId`, or without it still to tell.
     */
    const writeCutMessages = (
      threadId: ThreadId,
      messages: ReadonlyArray<Extract<OrchestrationV2TurnItem, { type: "user_message" }>>,
      toldByRunId?: RunId,
    ) =>
      Effect.gen(function* () {
        const updatedAt = yield* DateTime.now;
        const events: Array<OrchestrationV2DomainEvent> = [];
        for (const item of messages)
          events.push({
            id: yield* idAllocator.allocate.event({ threadId }),
            type: "turn-item.updated",
            threadId,
            ...(item.runId === null ? {} : { runId: item.runId }),
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            occurredAt: updatedAt,
            payload: {
              ...item,
              ...(toldByRunId === undefined
                ? {}
                : { status: "completed", steerDeliveryRunId: toldByRunId }),
              updatedAt,
            },
          });
        yield* eventSink.write({ events });
      }).pipe(Effect.ignore({ log: "Warn" }));

    /** What learns at the turn's end whether the agent dropped the prompt. */
    const settlePromptWith = (
      settlements: ReadonlyArray<(promptDropped: boolean) => Effect.Effect<void>>,
    ) =>
      settlements.length === 0
        ? {}
        : {
            settleInlinePromptDelivery: (promptDropped: boolean) =>
              Effect.forEach(settlements, (settle) => settle(promptDropped), { discard: true }),
          };

    /** What went along with a steer the agent never read is owed again. */
    const returnUnreadSteerNotes = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
      const threadId = thread.id;
      const told = thread.linkedSteerNotes;
      if (!told?.length) return thread;
      const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunIds: [...new Set(told.map((entry) => entry.runId))],
        turnItemTypes: ["user_message"],
      });
      let changed = false;
      for (const { runId: steeredRunId, steerId, ...notes } of told) {
        const read = turnItems.some(
          (item) =>
            item.type === "user_message" &&
            item.messageId === steerId &&
            item.runId === steeredRunId &&
            item.status === "completed" &&
            // A continuation claims the unread text before its prompt is built. Only a
            // read by the original turn included the notes that accompanied the steer.
            (item.steerDeliveryRunId === undefined || item.steerDeliveryRunId === steeredRunId),
        );
        yield* eventSink
          .returnThreadLink({
            threadId,
            messageId: steerId,
            settleSteer: steerId,
            ...(read ? {} : notes),
          })
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                changed = true;
              }),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("Linked chat notes not returned", cause),
            ),
          );
      }
      return changed
        ? yield* projectionStore.getThread(threadId).pipe(Effect.orElseSucceed(() => thread))
        : thread;
    });

    const start = Effect.fn("orchestrationV2.providerTurnStart.start")(function* (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly willRetry?: boolean;
      readonly attempt?: number;
    }) {
      const { runId } = input;
      yield* Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId });
      const context = yield* projectionStore.getTurnStartContext(input.threadId, runId);
      const run = context.runs.find((candidate) => candidate.id === runId);
      if (run === undefined) {
        return yield* new ProviderTurnStartError({ runId, cause: `Run ${runId} was not found.` });
      }
      if (run.status !== "starting") {
        // The effect is idempotent once the run has advanced or terminalized.
        return;
      }
      const projection = context.thread.linkedSteerNotes
        ? {
            ...context,
            // Still saved when this fails, so the next turn tries again. It never costs the turn.
            thread: yield* returnUnreadSteerNotes(context.thread).pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("Linked chat notes not returned", cause),
              ),
              Effect.orElseSucceed(() => context.thread),
            ),
          }
        : context;
      // The start decides by a few runs; only a handoff, a prepared compaction and an estimate
      // of the session's size go through all of them.
      const wholeHistory = yield* Effect.cached(
        Effect.suspend(() =>
          projectionStore.getThreadRecords(input.threadId, ["runs", "attempts", "providerTurns"]),
        ).pipe(
          NodeSqliteClient.readOnly,
          Effect.map((stored) => ({ ...projection, ...wholeTurnStartHistory(projection, stored) })),
        ),
      );
      const overview = isOverviewThreadId(input.threadId);
      const lineage = projection.thread.lineage;
      if (
        teamBoard !== undefined &&
        lineage?.relationshipToParent === "subagent" &&
        participatesInTeamBoard(projection.thread)
      ) {
        teamBoard.registerSubagent(projection.thread.id);
        if (lineage.parentThreadId !== null && projection.thread.forkedFrom?.type === "node")
          yield* teamBoard.prepareChild(lineage.parentThreadId, projection.thread.id);
      }
      // A brief written for another target ends, with the session it holds open, before
      // this turn opens one. A brief for this target is waited for until the deadline.
      if (Option.isSome(handoffBriefs))
        yield* handoffBriefs.value.settle({
          threadId: input.threadId,
          instanceId: run.providerInstanceId,
        });
      const briefDeadlineMs = (yield* Clock.currentTimeMillis) + HANDOFF_BRIEF_WAIT_MS;
      const rootNode = projection.nodes.find((candidate) => candidate.id === run.rootNodeId);
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === run.providerThreadId,
      );
      const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
      const checkpointScope = projection.checkpointScopes.find(
        (candidate) => candidate.id === rootNode?.checkpointScopeId,
      );
      // Completed runs that never sent the handoff made for them.
      const unsentHandoffRuns = overview
        ? []
        : projection.runs.filter(
            (source) =>
              source.id !== run.id &&
              source.status === "completed" &&
              projection.contextHandoffs.some(
                (handoff) =>
                  handoff.targetRunId === source.id &&
                  handoff.status === "ready" &&
                  handoff.delivery === undefined &&
                  handoff.toProviderThreadId === run.providerThreadId,
              ),
          );
      // `/compact` and a turn the provider began itself send no prompt that could carry one.
      const promptlessRunIds = new Set(
        unsentHandoffRuns.length === 0
          ? []
          : (yield* projectionStore.getThreadRecords(input.threadId, ["messages"], {
              messageIds: unsentHandoffRuns.map((source) => source.userMessageId),
            })).messages.flatMap((message) =>
              isProviderStartedTurn(message) ||
              (message.attachments.length === 0 && message.text.trim().toLowerCase() === "/compact")
                ? [message.runId]
                : [],
            ),
      );
      const wasCut = ContextHandoffService.cutByRestart(projection.runs);
      const readyHandoffs = overview
        ? []
        : projection.contextHandoffs.filter(
            (handoff) =>
              handoff.status === "ready" &&
              (handoff.targetRunId === run.id ||
                (handoff.toProviderThreadId === run.providerThreadId &&
                  projection.runs.some(
                    (source) =>
                      source.id === handoff.targetRunId &&
                      (source.status === "failed" ||
                        source.status === "interrupted" ||
                        wasCut(source) ||
                        (source.status === "completed" &&
                          handoff.delivery === undefined &&
                          promptlessRunIds.has(source.id))),
                  ))),
          );
      const subagentResults = readyHandoffs.filter(ContextHandoffService.isSubagentResult);
      // Its own notice or tool answer tells the lead a result; a turn that failed or was cut
      // does not make it news again. Only one nobody was to tell goes with the next prompt.
      const tasks =
        subagentResults.length === 0
          ? []
          : (yield* projectionStore.getThreadRecords(input.threadId, ["subagents"], {
              subagentRunIds: [...new Set(subagentResults.map((handoff) => handoff.targetRunId))],
            })).subagents;
      const isUntold = (handoff: OrchestrationV2ContextHandoff) => {
        // One that was given more work has a task for each, and their results tell them apart.
        const own = tasks.filter((task) =>
          handoff.fromProviderThreadIds.some((id) => id === task.providerThreadId),
        );
        const exact = own.filter((task) => task.result === handoff.summaryText);
        const unread = (exact.length > 0 ? exact : own).filter(
          (task) => task.completionDelivery?.state === "disposed",
        );
        if (unread.length === 0) return false;
        // Skip a known read copy only if each stopped task has its own answer going
        // with this prompt. Keep the old fallback for legacy or shared handoffs.
        const source = exact.find((task) => task.id === handoff.subagentTaskId);
        if (
          source?.runId !== handoff.targetRunId ||
          (source.completionDelivery?.state !== "acknowledged" &&
            source.completionDelivery?.state !== "delivered")
        )
          return true;
        return !unread.every((task) =>
          subagentResults.some(
            (other) =>
              other.subagentTaskId === task.id &&
              other.targetRunId === task.runId &&
              other.summaryText === task.result &&
              other.fromProviderThreadIds.some((id) => id === task.providerThreadId),
          ),
        );
      };
      const handoffs = readyHandoffs.filter(
        (handoff) => !ContextHandoffService.isSubagentResult(handoff) || isUntold(handoff),
      );
      const nativeForkTransfer = projection.contextTransfers.find(
        (transfer) =>
          transfer.type === "fork" &&
          transfer.targetThreadId === input.threadId &&
          transfer.targetRunId === run.id &&
          transfer.status === "pending" &&
          transfer.resolution === null,
      );
      if (
        rootNode === undefined ||
        attempt === undefined ||
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        message === undefined ||
        checkpointScope === undefined
      ) {
        return yield* new ProviderTurnStartError({
          runId,
          cause: `Run ${runId} is missing its execution projection state.`,
        });
      }
      const providerSessionId = providerThread.providerSessionId;
      // A turn the provider began itself never reads its prompt, so nothing told once goes
      // with it: saved results, handoffs and notes wait for the next prompt.
      const promptless = isProviderStartedTurn(message);
      // Settles a run that never reached the provider: one signal turn item plus
      // terminal run, attempt and root node, written only while the run is still
      // the current starting attempt.
      let settlementAttempted = false;
      const nextItemOrdinal =
        Math.max(
          0,
          ...projection.turnItems
            .filter((item) => item.runId === runId)
            .map((item) => item.ordinal),
        ) + 1;
      // The row about a slow start, also one a start before this one left open.
      let slowStart = openProviderStartItem(projection.turnItems, runId);
      const settleRunBeforeStart = Effect.fn("orchestrationV2.providerTurnStart.settleBeforeStart")(
        function* (input: {
          readonly signal: string;
          readonly automaticProviderRetry?: OrchestrationV2Run["automaticProviderRetry"];
          readonly status: "completed" | "failed" | "cancelled" | "starting";
          readonly now: DateTime.Utc;
          /** Omitted when the run never started, so `startedAt` stays as projected. */
          readonly startedAt?: DateTime.Utc;
          readonly providerInstanceId: OrchestrationV2Run["providerInstanceId"];
          readonly itemProviderThreadId: OrchestrationV2ProviderThread["id"];
          readonly item?:
            | Pick<
                Extract<OrchestrationV2TurnItem, { type: "compaction" }>,
                "type" | "title" | "driver"
              >
            | Pick<
                Extract<OrchestrationV2TurnItem, { type: "error" }>,
                "type" | "title" | "failure"
              >
            | Pick<
                Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
                "type" | "title" | "input" | "output" | "exitCode"
              >;
          /** Emitted after the run events when the provider thread should go idle. */
          readonly providerThreadUpdate?: OrchestrationV2ProviderThread;
          /** Checked right before the write; false leaves the run as it is. */
          readonly beforeWrite?: Effect.Effect<boolean>;
          readonly additionalEvents?: ReadonlyArray<OrchestrationV2DomainEvent>;
        }) {
          if (input.status !== "starting") settlementAttempted = true;
          const { now, status } = input;
          const retry =
            input.automaticProviderRetry === undefined
              ? {}
              : { automaticProviderRetry: input.automaticProviderRetry };
          const started = input.startedAt === undefined ? {} : { startedAt: input.startedAt };
          const replaced = input.item?.type === "error" ? slowStart : undefined;
          const item: OrchestrationV2TurnItem | undefined =
            input.item === undefined
              ? undefined
              : {
                  id:
                    replaced?.id ??
                    idAllocator.derive.runSignalTurnItem({ runId, signal: input.signal }),
                  threadId: projection.thread.id,
                  runId,
                  nodeId: rootNode.id,
                  providerThreadId: input.itemProviderThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: replaced?.ordinal ?? nextItemOrdinal + (slowStart === undefined ? 0 : 1),
                  status: status === "starting" ? "completed" : status,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  ...input.item,
                  ...retry,
                };
          // A run that ends without an error still ends the row about its slow start.
          const endedSlowStart =
            status === "starting" || replaced !== undefined || slowStart === undefined
              ? undefined
              : endProviderStartItem(
                  slowStart,
                  status === "completed" ? "completed" : "interrupted",
                  now,
                );
          const limit =
            status === "failed" && item?.type === "error" && Option.isSome(serverSettings)
              ? yield* rememberLimitPreference(item.failure, serverSettings.value.getSettings)
              : {};
          const eventPayloads = [
            ...[endedSlowStart, item].flatMap((payload) =>
              payload === undefined ? [] : [{ type: "turn-item.updated" as const, payload }],
            ),
            ...(status === "starting"
              ? []
              : ([
                  {
                    type: "run.updated",
                    payload: { ...run, status, ...started, ...retry, ...limit, completedAt: now },
                  },
                  {
                    type: "run-attempt.updated",
                    payload: { ...attempt, status, ...started, completedAt: now },
                  },
                  {
                    type: "node.updated",
                    payload: { ...rootNode, status, ...started, completedAt: now },
                  },
                ] as const)),
            ...(input.providerThreadUpdate === undefined
              ? []
              : [
                  {
                    type: "provider-thread.updated" as const,
                    payload: input.providerThreadUpdate,
                  },
                ]),
          ] as const;
          const events = yield* Effect.forEach(eventPayloads, (event) =>
            Effect.gen(function* () {
              return {
                ...event,
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                threadId: projection.thread.id,
                runId,
                nodeId: rootNode.id,
                providerInstanceId: input.providerInstanceId,
                occurredAt: now,
              } satisfies OrchestrationV2DomainEvent;
            }),
          );
          if (input.beforeWrite !== undefined && !(yield* input.beforeWrite))
            return "unused" as const;
          const written = yield* eventSink.writeIfRunCurrent({
            threadId: projection.thread.id,
            runId,
            activeAttemptId: attempt.id,
            expectedStatus: "starting",
            events: [...events, ...(input.additionalEvents ?? [])],
            effects:
              status === "failed" && item?.type === "error"
                ? RunExecutionService.remoteLimitContinuation(projection.thread, run, item.failure)
                : [],
          });
          if (!written.committed) return "stopped" as const;
          if (status === "starting") return "switched" as const;
          return "settled" as const;
        },
      );
      /**
       * Moves the provider thread onto a compaction prepared while it worked. A compaction run then
       * ends without a provider turn; any other run starts again on the compacted session.
       */
      const applyPreparedCompaction = Effect.fn(
        "orchestrationV2.providerTurnStart.applyPreparedCompaction",
      )(function* (input: {
        readonly compaction: PreparedBackgroundCompaction;
        readonly applyPreparedCompaction: NonNullable<
          ProviderAdapter.ProviderAdapterV2SessionRuntime["applyPreparedCompaction"]
        >;
        readonly discard: ProviderAdapter.ProviderAdapterV2SessionRuntime["discardPreparedCompaction"];
        readonly sessionThreshold: number | undefined;
        readonly message: "compaction" | "other_slash" | "normal";
        readonly run: OrchestrationV2Run;
        readonly providerThread: OrchestrationV2ProviderThread;
        readonly projection: Pick<
          OrchestrationV2ThreadProjection,
          "runs" | "attempts" | "providerTurns" | "turnItems" | "contextHandoffs"
        >;
        readonly driver: OrchestrationV2ProviderThread["driver"];
      }) {
        const { compaction, run, providerThread } = input;
        const logContext = {
          threadId: run.threadId,
          runId: run.id,
          providerThreadId: providerThread.id,
        };
        const enabled = backgroundEnabled;
        // A delivery still pending on the source is settled by a turn on the source; moving now
        // would leave it there and send its history again. Kept for a later turn.
        const sourceNativeId = providerThread.nativeThreadRef?.nativeId;
        if (
          input.projection.contextHandoffs.some(
            (handoff) =>
              handoff.toProviderThreadId === providerThread.id &&
              handoff.delivery?.status === "pending" &&
              handoff.delivery.nativeThreadId === sourceNativeId,
          )
        ) {
          return "unused" as const;
        }
        const matches =
          backgroundCompactionMatches(compaction, { providerThread, run }) && (yield* enabled);
        // The turn-start projection holds only this run's items; usage from before an earlier
        // compaction no longer measures the session.
        const compactions = matches
          ? yield* projectionStore
              .getThreadRecords(run.threadId, ["turnItems"], {
                turnItemTypes: ["compaction"],
                turnItemStatuses: ["completed"],
              })
              .pipe(
                Effect.map((records) => records.turnItems),
                Effect.orElseSucceed(() => input.projection.turnItems),
              )
          : [];
        const reason = matches
          ? backgroundCompactionApplyReason({
              compaction,
              message: input.message,
              usageByRun: providerThreadUsageByRun(
                { ...input.projection, turnItems: compactions },
                providerThread.id,
                run.ordinal,
              ),
              sessionThreshold: input.sessionThreshold,
            })
          : null;
        // Kept for a later turn only while it still fits the session and nothing asked to compact.
        if (reason === null && matches && input.message !== "compaction") return "unused" as const;
        // Keep the copy visible to invalidation until the write. The taker owns all cleanup.
        let committed = false;
        const applyTaken = Effect.gen(function* () {
          if (reason === null || reason === "does_not_fit") return "unused" as const;
          const applied = yield* input
            .applyPreparedCompaction({
              providerThread,
              prepared: compaction.prepared,
              modelSelection: compaction.modelSelection,
            })
            .pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                (cause) =>
                  Effect.logWarning("background compaction could not be applied", {
                    ...logContext,
                    cause,
                  }).pipe(Effect.as(null)),
              ),
            );
          if (applied?.nativeThreadRef?.nativeId == null) return "unused" as const;
          const now = yield* DateTime.now;
          // Usage measured before the switch counts what the compaction removed.
          const switched: OrchestrationV2ProviderThread = {
            ...applied,
            contextUsage: null,
            updatedAt: now,
          };
          const item = {
            type: "compaction" as const,
            title: "Context compacted",
            driver: input.driver,
          };
          const signal = "background-compaction";
          // The copy holds everything the source session did, so history delivered to the source
          // stays delivered; otherwise a missed run's retry would be sent into the copy again.
          const copyNativeThreadId = applied.nativeThreadRef.nativeId;
          const carriedHandoffs = yield* Effect.forEach(
            input.projection.contextHandoffs.filter(
              (handoff) =>
                handoff.toProviderThreadId === providerThread.id &&
                handoff.delivery !== undefined &&
                handoff.delivery.status !== "pending" &&
                handoff.delivery.nativeThreadId === sourceNativeId,
            ),
            (handoff) =>
              Effect.gen(function* () {
                return {
                  id: yield* idAllocator.allocate.event({ threadId: run.threadId }),
                  type: "context-handoff.updated" as const,
                  threadId: run.threadId,
                  runId: run.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...handoff,
                    delivery: { ...handoff.delivery!, nativeThreadId: copyNativeThreadId },
                    updatedAt: now,
                  },
                } satisfies OrchestrationV2DomainEvent;
              }),
          );
          const command = reason === "compaction_command";
          return yield* settleRunBeforeStart({
            signal,
            status: command ? "completed" : "starting",
            now,
            startedAt: now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: providerThread.id,
            item,
            providerThreadUpdate: command ? { ...switched, status: "idle" } : switched,
            beforeWrite: enabled.pipe(
              Effect.flatMap((on) =>
                on ? backgroundCompactions.release(compaction) : Effect.succeed(false),
              ),
            ),
            additionalEvents: carriedHandoffs,
          }).pipe(
            Effect.tap((outcome) =>
              Effect.sync(() => {
                committed = outcome === "switched" || outcome === "settled";
              }),
            ),
            Effect.uninterruptible,
            Effect.tap((outcome) =>
              Effect.logInfo("background compaction apply", { ...logContext, reason, outcome }),
            ),
          );
        });
        return yield* Effect.acquireUseRelease(
          backgroundCompactions.take(compaction),
          (taken) => (taken ? applyTaken : Effect.succeed("unused" as const)),
          (taken) =>
            !taken || committed
              ? Effect.void
              : backgroundCompactions
                  .release(compaction)
                  .pipe(Effect.andThen(input.discard?.(compaction.prepared) ?? Effect.void)),
        );
      });

      return yield* Effect.gen(function* () {
        const recoveryRun =
          run.promptRecoveryOfRunId === undefined || attempt.reason === "steering_restart"
            ? undefined
            : projection.runs.find((source) => source.id === run.promptRecoveryOfRunId);
        const providerMessage =
          recoveryRun === undefined
            ? message
            : (projection.messages.find((source) => source.id === recoveryRun.userMessageId) ??
              message);
        if (
          providerMessage.linkedPeer !== undefined &&
          liveLinkById(projection.thread, providerMessage.linkedPeer.linkId) === undefined
        ) {
          yield* settleRunBeforeStart({
            signal: "link-unlinked",
            status: "cancelled",
            now: yield* DateTime.now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: providerThread.id,
          });
          return;
        }
        const inputError = expandedCitationInputError(providerMessage.text);
        if (inputError !== undefined) {
          yield* settleRunBeforeStart({
            signal: "expanded-input-too-long",
            status: "failed",
            now: yield* DateTime.now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: providerThread.id,
            item: {
              type: "error",
              title: "Message is too long",
              failure: makeProviderFailure({ class: "validation_error", message: inputError }),
            },
          });
          return;
        }
        if (
          !fromLinkedChat(message) &&
          message.attachments.length === 0 &&
          isSlashCommand(message.text)
        ) {
          const isEmptyCompaction =
            message.text.trim().toLowerCase() === "/compact" && !projection.hasConversation;
          // Preparing a run may already point the thread at a newly selected
          // provider. Account commands still belong to its last native session.
          const nativeThreads = new Map(
            projection.providerThreads
              .filter(
                (candidate) => candidate.ownerNodeId === null && candidate.nativeThreadRef !== null,
              )
              .map((candidate) => [candidate.id, candidate]),
          );
          const previousNativeRun = projection.runs.reduce<OrchestrationV2Run | undefined>(
            (previous, candidate) =>
              candidate.ordinal < run.ordinal &&
              candidate.providerThreadId !== null &&
              nativeThreads.has(candidate.providerThreadId) &&
              (previous === undefined || candidate.ordinal > previous.ordinal)
                ? candidate
                : previous,
            undefined,
          );
          const nativeThread = nativeThreads.get(
            previousNativeRun?.providerThreadId ??
              projection.thread.activeProviderThreadId ??
              providerThread.id,
          );
          const authInstanceId = nativeThread?.providerInstanceId ?? run.providerInstanceId;
          const authResult = isEmptyCompaction
            ? null
            : yield* Effect.result(
                providerAuth.tryHandlePromptCommand({
                  instanceId: authInstanceId,
                  text: projectComposerContextForProvider({
                    text: message.text,
                    records: message.context?.records ?? [],
                  }),
                  hasAttachments: false,
                }),
              );
          if (isEmptyCompaction || authResult?._tag === "Failure" || authResult?.success) {
            const now = yield* DateTime.now;
            const failure = isEmptyCompaction
              ? makeProviderFailure({
                  class: "validation_error",
                  message: "There is nothing to compact yet. Send a message first.",
                })
              : authResult?._tag === "Failure"
                ? makeProviderFailure({
                    class: "permission_error",
                    message: authResult.failure.detail,
                  })
                : undefined;
            const status = failure === undefined ? "completed" : "failed";
            yield* settleRunBeforeStart({
              signal: isEmptyCompaction ? "empty-compaction" : "provider-sign-out",
              status,
              now,
              startedAt: now,
              providerInstanceId: authInstanceId,
              itemProviderThreadId: nativeThread?.id ?? providerThread.id,
              item:
                failure !== undefined
                  ? {
                      type: "error",
                      title: isEmptyCompaction
                        ? "Cannot compact an empty thread"
                        : "Provider sign-out failed",
                      failure,
                    }
                  : {
                      type: "command_execution",
                      title: "Provider signed out",
                      input: message.text.trim(),
                      output: "Provider signed out",
                      exitCode: 0,
                    },
              providerThreadUpdate: EventSink.providerThreadStatusWrite({
                ...providerThread,
                status: providerThread.nativeThreadRef === null ? "not_loaded" : "idle",
                updatedAt: now,
              }),
            });
            return;
          }
        }
        const worktreePath = projection.thread.worktreePath;
        // Every startup checks for restoration before opening the session. Serialize
        // that check and repair so nobody sees a checkout partway through recreation.
        const checkout = yield* Effect.result(
          worktreePath === null
            ? restoreMissingWorktree(projection.thread)
            : worktreeRestores.withLock(
                path.resolve(worktreePath),
                restoreMissingWorktree(projection.thread),
              ),
        );
        if (checkout._tag === "Failure") {
          if (input.willRetry === true) return yield* checkout.failure;
          yield* settleRunBeforeStart({
            signal: "worktree-recreate-failure",
            status: "failed",
            now: yield* DateTime.now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: providerThread.id,
            item: {
              type: "error",
              title: "Could not restore the checkout",
              failure: makeProviderFailure({
                class: "unknown",
                code: checkout.failure._tag,
                message: checkout.failure.message,
              }),
            },
          });
          return;
        }
        const inheritedBackgroundTurnItems = yield* readInheritedBackgroundTurnItems({
          threadId: projection.thread.id,
          currentProviderThreadId: providerThread.id,
          currentRunOrdinal: run.ordinal,
        });
        const runControls = makeRunControls({
          threadId: projection.thread.id,
          runId: run.id,
          attemptId: attempt.id,
          providerThreadId: providerThread.id,
          runOrdinal: run.ordinal,
          inheritedBackgroundTurnItems,
        });
        const { isCurrentAttemptInStatus } = runControls;

        // Keep the durable run (and retries copied from it) on Default. Use one
        // selection for the native session, its resume/fork, and the turn itself.
        // The account this turn uses is one the next choice weighs.
        if (Option.isSome(registry))
          yield* registry.value
            .refreshStaleUsageLimits([run.modelSelection.instanceId])
            .pipe(Effect.ignoreCause);
        const modelSelection = Option.isSome(registry)
          ? yield* registry.value.resolveTurnModelSelection(run.modelSelection)
          : run.modelSelection;
        if (modelSelection === null) {
          yield* settleRunBeforeStart({
            signal: "effort-required",
            status: "failed",
            now: yield* DateTime.now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: providerThread.id,
            item: {
              type: "error",
              title: "Choose an effort",
              failure: makeProviderFailure({
                class: "validation_error",
                message:
                  "This model only offers opt-in modes. Choose one in the model picker and send again.",
              }),
            },
          });
          return;
        }
        const baseRuntimePolicy = yield* runtimePolicy.resolve({
          thread: projection.thread,
          modelSelection,
        });
        const resolvedRuntimePolicy = overview
          ? {
              ...baseRuntimePolicy,
              approvalPolicy: "never" as const,
              sandboxPolicy: { type: "readOnly" },
            }
          : baseRuntimePolicy;
        if (!(yield* isCurrentAttemptInStatus("starting"))) return;
        const existingSessionProjection = projection.providerSessions.find(
          (candidate) => candidate.id === providerSessionId,
        );
        if (overview && providerThread.nativeThreadRef !== null) {
          yield* providerSessions.release({ providerSessionId, reason: "manual_shutdown" });
          if (!(yield* isCurrentAttemptInStatus("starting"))) return;
        }
        // The user's next request leaves a session whose last turn ended on agy's media-limit
        // warning, even when an older build recorded that turn as completed: every request
        // to it resends the same images. One indexed read, only when the cheap checks pass.
        const mediaLimitedRun = overview
          ? undefined
          : MediaLimitRecovery.mediaLimitedSessionCandidate({
              run,
              message,
              providerThread,
              runs: projection.runs,
              attempts: projection.attempts,
            });
        const retiredMediaSession =
          mediaLimitedRun !== undefined &&
          MediaLimitRecovery.isMediaLimitReply(
            yield* projectionStore.getRunFinalReply(input.threadId, mediaLimitedRun.id),
          );
        const strandedRun = overview
          ? undefined
          : MediaLimitRecovery.strandedMediaLimitWorkCandidate({
              run,
              message,
              providerThread,
              runs: projection.runs,
              attempts: projection.attempts,
            });
        if (
          strandedRun !== undefined &&
          MediaLimitRecovery.failedOnMediaLimit(
            (yield* projectionStore.getThreadRecords(input.threadId, ["turnItems"], {
              turnItemRunIds: [strandedRun.id],
              turnItemTypes: ["error"],
            })).turnItems,
          )
        ) {
          const notice =
            "Antigravity's session for this chat passed its image limit, so this update from its earlier work was not carried into a new session. Send a message to continue in a fresh session.";
          yield* settleRunBeforeStart({
            signal: "media-limit-stranded-work",
            status: "failed",
            now: yield* DateTime.now,
            providerInstanceId: run.providerInstanceId,
            itemProviderThreadId: providerThread.id,
            item: {
              type: "error",
              title: "Not continued",
              failure: makeProviderFailure({
                class: "provider_error",
                code: "ANTIGRAVITY_MEDIA_LIMIT_STRANDED",
                message: notice,
                summary: notice,
                retryable: false,
              }),
            },
          });
          return;
        }
        const writeProviderStart = Effect.fnUntraced(function* (
          item: NonNullable<typeof slowStart>,
        ) {
          yield* eventSink.writeIfRunCurrent({
            threadId: projection.thread.id,
            runId,
            activeAttemptId: attempt.id,
            expectedStatus: "starting",
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "turn-item.updated",
                threadId: projection.thread.id,
                runId,
                nodeId: rootNode.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: item.updatedAt,
                payload: item,
              },
            ],
          });
        });
        const openingAt = yield* DateTime.now;
        const slowStartWatch = yield* Effect.sleep(SLOW_PROVIDER_START).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              if (slowStart !== undefined) return;
              slowStart = slowProviderStartItem({
                run,
                rootNodeId: rootNode.id,
                ordinal: nextItemOrdinal,
                startedAt: openingAt,
                now: yield* DateTime.now,
              });
              yield* writeProviderStart(slowStart);
            }).pipe(Effect.uninterruptible),
          ),
          Effect.ignoreCause({ log: true }),
          Effect.forkScoped,
        );
        const sessionResult = yield* Effect.result(
          providerSessions.open({
            isSubagent: projection.thread.lineage.relationshipToParent === "subagent",
            threadId: projection.thread.id,
            thread: projection.thread,
            providerSessionId,
            modelSelection,
            runtimePolicy: resolvedRuntimePolicy,
            ...(overview || existingSessionProjection === undefined
              ? {}
              : { resumeFromSession: existingSessionProjection }),
            // ACP may eagerly load a conversation before resumeThread can refuse it.
            ...(overview ||
            retiredMediaSession ||
            providerThread.nativeThreadRef?.nativeId == null ||
            providerThread.nativeMetadata?.invalidatedAcpSessionId ===
              providerThread.nativeThreadRef.nativeId
              ? {}
              : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
            ...(overview || providerThread.nativeMetadata?.itemIdentityVersion === undefined
              ? {}
              : {
                  initialProviderItemIdentityVersion:
                    providerThread.nativeMetadata.itemIdentityVersion,
                }),
          }),
        );
        // The last start attempt fails the run with the provider's own reason
        // instead of leaving it `starting` after the effect gives up. A run that
        // already left `starting` is not overwritten, and a failed write returns
        // its error to the effect worker.
        const startFailure = (error: Error) => {
          const root = providerFailureRootCause(error);
          return makeProviderFailure({
            cause: error,
            message: knownProviderFailureMessage(error) ?? root.message ?? error.message,
            code: root.kind,
            // Nothing is wrong with the account or the model, and no other gets past this.
            class: isWorkspaceMissing(error) ? "unknown" : "provider_error",
          });
        };
        // Opening a session or loading its history has not sent the prompt. Park it
        // immediately instead of consuming the outbox's attempts on a dead connection.
        const lostConnection = (failure: ReturnType<typeof startFailure>) =>
          failure.class === "transport_error" && failure.retryable === true;
        const settleStartFailure = (failed: {
          readonly signal: string;
          readonly title: string;
          readonly failure: ReturnType<typeof startFailure>;
        }) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const automaticProviderRetry =
              lostConnection(failed.failure) && !isSignOutCommand(providerMessage)
                ? yield* retryAfterProviderFailure(
                    failed.failure,
                    run.automaticProviderRetry,
                    now,
                    reachesProvider(run.providerInstanceId),
                    false,
                  )
                : undefined;
            yield* settleRunBeforeStart({
              signal: failed.signal,
              status: "failed",
              now,
              automaticProviderRetry,
              providerInstanceId: run.providerInstanceId,
              itemProviderThreadId: providerThread.id,
              item: { type: "error", title: failed.title, failure: failed.failure },
            });
          });
        // Each unanswered try is a minute and a half in which the chat shows nothing, and a refused
        // model or account costs a whole start of the program. The second try is for a computer
        // that was only busy, or a model list that had not loaded yet.
        const failsAgain = (error: unknown, classified: ReturnType<typeof startFailure>) =>
          (input.attempt ?? 1) > 1 &&
          (isUnansweredStart(error) ||
            classified.class === "validation_error" ||
            providerAccountFailureReason(classified.class) !== undefined);
        const canRetryOpen = (
          failure: ProviderSessionManager.ProviderSessionManagerV2Error,
          classified: ReturnType<typeof startFailure>,
        ) =>
          input.willRetry === true &&
          failure._tag !== "ProviderWorkspaceMissingError" &&
          classified.class !== "usage_limit" &&
          !lostConnection(classified) &&
          !failsAgain(failure, classified) &&
          !(
            "cause" in failure &&
            isProviderAdapterOpenSessionError(failure.cause) &&
            failure.cause.requiresSignIn === true
          );
        if (sessionResult._tag === "Failure") {
          const failure = sessionResult.failure;
          const classified = startFailure(failure);
          if (canRetryOpen(failure, classified)) return yield* failure;
          yield* settleStartFailure({
            signal: "provider-session-open-failure",
            title: "The agent did not start",
            failure: classified,
          });
          return;
        }
        let session = sessionResult.success;
        if (!(yield* isCurrentAttemptInStatus("starting"))) return;
        const preparedCompaction =
          session.applyPreparedCompaction === undefined ||
          overview ||
          recoveryRun !== undefined ||
          nativeForkTransfer !== undefined ||
          handoffs.length > 0 ||
          run.restartContinuationOfRunId !== undefined ||
          attempt.reason === "steering_restart" ||
          providerThread.status === "error" ||
          retiredMediaSession ||
          projection.runs.some(
            (other) =>
              other.id !== run.id &&
              other.providerThreadId === providerThread.id &&
              (other.status === "preparing" ||
                other.status === "starting" ||
                other.status === "running" ||
                other.status === "waiting"),
          )
            ? undefined
            : yield* backgroundCompactions.ready(providerThread.id);
        if (preparedCompaction !== undefined) {
          const applied = yield* applyPreparedCompaction({
            compaction: preparedCompaction,
            applyPreparedCompaction: session.applyPreparedCompaction!,
            discard: session.discardPreparedCompaction,
            sessionThreshold: yield* (
              session.compactionThreshold?.(preparedCompaction.sourceNativeThreadId) ??
                Effect.undefined
            ),
            message:
              providerMessage.attachments.length === 0 &&
              providerMessage.text.trim().toLowerCase() === "/compact"
                ? "compaction"
                : isSlashCommand(providerMessage.text)
                  ? "other_slash"
                  : "normal",
            run,
            providerThread,
            projection: yield* wholeHistory,
            driver: session.driver,
          });
          if (applied === "settled" || applied === "stopped") return;
          if (applied === "switched") {
            return COMPACTION_SWITCHED;
          }
        }
        // Only the provider's own thread load fails the run on the last attempt;
        // store, id and handoff failures around it keep their typed errors.
        const loadFromProvider = (
          load: Effect.Effect<
            OrchestrationV2ProviderThread,
            ProviderAdapter.ProviderAdapterV2Error
          >,
        ) =>
          Effect.gen(function* () {
            const loaded = yield* Effect.result(load);
            if (loaded._tag === "Success") return loaded.success;
            const classified = startFailure(loaded.failure);
            if (
              input.willRetry === true &&
              classified.class !== "usage_limit" &&
              !lostConnection(classified) &&
              !failsAgain(loaded.failure, classified)
            )
              return yield* loaded.failure;
            yield* settleStartFailure({
              signal: "provider-thread-load-failure",
              title: "The turn could not start",
              failure: classified,
            });
            return undefined;
          });
        let limitedSource: OrchestrationV2Run | undefined;
        let retryLimitedRecovery = false;
        // A provider's terminal refusal is stronger evidence than cached quota windows,
        // which may be stale, account-wide, or scoped to another model.
        for (const source of overview || promptless ? [] : projection.runs.toReversed()) {
          if (source.ordinal >= run.ordinal) continue;
          if (source.status !== "failed") break;
          if (modelSelectionsEqual(source.modelSelection, run.modelSelection)) {
            if (!handoffs.some((handoff) => handoff.targetRunId === source.id)) break;
            retryLimitedRecovery = true;
            continue;
          }
          if (
            (yield* projectionStore.getTurnStartHistory(input.threadId, [source.id])).some(
              (item) => item.type === "error" && item.failure.class === "usage_limit",
            )
          )
            limitedSource = source;
          break;
        }
        let effectiveHandoffs = handoffs;
        let resumeFellBack = false;
        const firstTurn = !projection.providerTurns.some(
          (turn) => turn.providerThreadId === providerThread.id,
        );
        // A fresh session of a fork needs its ancestors even when there are no local
        // turns left to trigger a switch handoff. A native fork is handled first below.
        const needsForkHistory =
          projection.thread.forkedFrom?.type === "run" &&
          !handoffs.some(
            (handoff) =>
              handoff.targetRunId === run.id && handoff.strategy === "full_thread_summary",
          );
        const recoverWithHandoff = Effect.fnUntraced(function* (
          rewound?: OrchestrationV2ProviderThread,
        ) {
          if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
          let replacement =
            rewound ??
            (yield* loadFromProvider(
              session.ensureThread({
                threadId: projection.thread.id,
                title: projection.thread.title,
                modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
                providerSessionId,
                // The native ref is dropped so the adapter binds a fresh native
                // session instead of retrying the resume that just failed, while
                // still adopting this row's identity.
                existingProviderThread: {
                  ...providerThread,
                  nativeThreadRef: null,
                  nativeConversationHeadRef: null,
                  contextUsage: null,
                },
              }),
            ));
          if (replacement === undefined) return undefined;
          if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
          if (
            rewound === undefined &&
            providerThread.nativeThreadRef?.nativeId != null &&
            replacement.nativeThreadRef?.nativeId === providerThread.nativeThreadRef.nativeId
          ) {
            // Some single-session harnesses bind ensureThread to their current native
            // session. Reopen the destination host without a resume id in that case.
            yield* providerSessions.release({ providerSessionId, reason: "manual_shutdown" });
            const opened = yield* Effect.result(
              providerSessions.open({
                isSubagent: projection.thread.lineage.relationshipToParent === "subagent",
                threadId: projection.thread.id,
                thread: projection.thread,
                providerSessionId,
                modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
              }),
            );
            if (opened._tag === "Failure") {
              const classified = startFailure(opened.failure);
              if (canRetryOpen(opened.failure, classified)) return yield* opened.failure;
              yield* settleStartFailure({
                signal: "provider-session-open-failure",
                title: "The agent did not start",
                failure: classified,
              });
              return undefined;
            }
            session = opened.success;
            if (!(yield* isCurrentAttemptInStatus("starting"))) return undefined;
            replacement = yield* loadFromProvider(
              session.ensureThread({
                threadId: projection.thread.id,
                title: projection.thread.title,
                modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
                providerSessionId,
                existingProviderThread: {
                  ...providerThread,
                  nativeThreadRef: null,
                  nativeConversationHeadRef: null,
                  contextUsage: null,
                },
              }),
            );
            if (replacement === undefined) return undefined;
          }
          // Coverage and the history read must agree after rollback. A queued
          // or discarded tail was never delivered to the replacement session.
          const history = yield* wholeHistory;
          const { runs } = history;
          const kept = runsToRetell(run, history).filter(
            (source) =>
              source.id !== recoveryRun?.id ||
              !neverReachedProvider(source, history.attempts, history.providerTurns),
          );
          const items = yield* ContextHandoffService.readHandoffHistory(
            projectionStore.getThreadRecords,
            input.threadId,
            [null, ...kept.map((source) => source.id)],
            true,
          );
          // The original chat may no longer be on this computer.
          if (needsForkHistory && items.length === 0) return replacement;
          const transferId = yield* idAllocator.allocate.contextTransfer({
            sourceThreadId: projection.thread.id,
            targetThreadId: projection.thread.id,
            type: "provider_resume_fallback",
          });
          const createdAt = yield* DateTime.now;
          const handoff = yield* contextHandoffService.prepareProviderHandoff({
            threadId: projection.thread.id,
            targetRunId: run.id,
            transferId,
            fromProviderThreadIds: [providerThread.id],
            toProviderThreadId: providerThread.id,
            fromProviderInstanceId: providerThread.providerInstanceId,
            toProviderInstanceId: run.providerInstanceId,
            coveredRunOrdinals: {
              from: 1,
              to: kept.reduce((last, source) => Math.max(last, source.ordinal), 1),
            },
            strategy: "full_thread_summary",
            runs,
            items: items.filter(
              // A restart's repeat has these in its own prompt.
              (item) => item.type !== "user_message" || item.steerDeliveryRunId !== run.id,
            ),
            createdAt,
          });
          effectiveHandoffs = [
            ...effectiveHandoffs.filter((candidate) => candidate.targetRunId !== run.id),
            handoff,
            ...effectiveHandoffs.filter((candidate) => candidate.targetRunId === run.id),
          ];
          resumeFellBack = true;
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-handoff.updated",
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: createdAt,
                payload: handoff,
              },
              {
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "context-transfer.updated",
                threadId: projection.thread.id,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: createdAt,
                payload: {
                  id: transferId,
                  type: "provider_handoff",
                  sourceThreadId: projection.thread.id,
                  targetThreadId: projection.thread.id,
                  sourcePoint: { threadId: projection.thread.id },
                  basePoint: null,
                  sourceProviderInstanceId: providerThread.providerInstanceId,
                  targetProviderInstanceId: run.providerInstanceId,
                  targetRunId: run.id,
                  status: "resolved_portable",
                  resolution: { strategy: "portable_context", contextHandoffId: handoff.id },
                  createdBy: "system",
                  error: null,
                  createdAt,
                  updatedAt: createdAt,
                  consumedAt: null,
                },
              },
            ],
          });
          return replacement;
        });
        let loadedProviderThread = yield* Effect.gen(function* () {
          if (nativeForkTransfer !== undefined) {
            const sourceProjection = yield* projectionStore.getThreadRecords(
              nativeForkTransfer.sourceThreadId,
              ["runs", "providerThreads", "attempts", "providerTurns"],
            );
            const sourceRun = sourceProjection.runs.find(
              (candidate) => candidate.id === nativeForkTransfer.sourcePoint.runId,
            );
            const sourceProviderThread = sourceProjection.providerThreads.find(
              (candidate) => candidate.id === sourceRun?.providerThreadId,
            );
            const sourceAttempt = sourceProjection.attempts.find(
              (candidate) => candidate.id === sourceRun?.activeAttemptId,
            );
            const sourceProviderTurn =
              latestProviderTurnForAttempt(sourceProjection.providerTurns, sourceAttempt?.id) ??
              sourceProjection.providerTurns.find(
                (candidate) => candidate.id === sourceAttempt?.providerTurnId,
              );
            if (sourceRun === undefined || sourceProviderThread === undefined) {
              return yield* new ProviderTurnStartError({
                runId,
                cause: `Native fork transfer ${nativeForkTransfer.id} has no source provider execution.`,
              });
            }
            return yield* loadFromProvider(
              session.forkThread({
                sourceProviderThread,
                sourceProviderTurns: sourceProjection.providerTurns,
                targetThreadId: projection.thread.id,
                modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
                ...(sourceProviderTurn === undefined
                  ? {}
                  : { providerTurnId: sourceProviderTurn.id }),
              }),
            );
          }
          if (!overview && providerThread.nativeThreadRef === null && needsForkHistory)
            return yield* recoverWithHandoff();
          if (
            !overview &&
            providerThread.nativeThreadRef === null &&
            run.providerRetryContinuationOfRunId === undefined &&
            projection.runs.findLast(
              (source) =>
                source.providerThreadId === providerThread.id &&
                source.ordinal < run.ordinal &&
                source.startedAt !== null,
            )?.status === "rolled_back" &&
            (runsToRetell(run, projection).some(
              (source) => source.providerThreadId === providerThread.id,
            ) ||
              // An imported chat's messages have no run.
              (projection.thread.historyOrigin === "v1_import" &&
                !handoffs.some((handoff) => handoff.targetRunId === run.id)))
          )
            // An undo went back to before this agent's session was replaced: what stays is only
            // here, as text.
            return yield* recoverWithHandoff();
          if (overview || providerThread.nativeThreadRef === null) {
            // Hand the run's provider thread to the adapter so it adopts this
            // row's identity when attaching native state. An adapter that mints
            // its own row instead leaves two live rows per app thread, and
            // `activeProviderThreadId` then flaps between them on every update.
            return yield* loadFromProvider(
              session.ensureThread({
                threadId: projection.thread.id,
                title: projection.thread.title,
                modelSelection,
                runtimePolicy: resolvedRuntimePolicy,
                providerSessionId,
                existingProviderThread: overview
                  ? {
                      ...providerThread,
                      nativeThreadRef: null,
                      nativeConversationHeadRef: null,
                      nativeMetadata: null,
                      contextUsage: null,
                    }
                  : providerThread,
              }),
            );
          }
          if (retiredMediaSession) {
            yield* Effect.logInfo("Antigravity session passed its media limit; starting fresh", {
              providerThreadId: providerThread.id,
              runId,
              failedRunId: mediaLimitedRun?.id,
            });
            return yield* recoverWithHandoff();
          }
          // Inline history travels with the prompt, whether the retry repeats an uncertain
          // request or just asks to continue an accepted one. Resume the same conversation.
          // A separate native injection still cannot be repeated on an uncertain receipt.
          const retryingInlinePrompt =
            run.providerRetryContinuationOfRunId !== undefined &&
            !isNativeMaintenanceCommand(message) &&
            session.injectHistory === undefined;
          const uncertainDelivery =
            !retryingInlinePrompt &&
            projection.contextHandoffs.some(
              (handoff) =>
                handoff.toProviderThreadId === providerThread.id &&
                handoff.delivery?.nativeThreadId === providerThread.nativeThreadRef?.nativeId &&
                handoff.delivery?.status === "pending",
            );
          const lastRun = MediaLimitRecovery.previousSessionRun(
            { run, providerThread, runs: projection.runs, attempts: projection.attempts },
            "codex",
          );
          // Codex resumes such a session, then every turn in it fails the same way.
          const refusedHistory =
            lastRun?.status === "failed" &&
            (yield* projectionStore.getThreadRecords(input.threadId, ["turnItems"], {
              turnItemRunIds: [lastRun.id],
              turnItemTypes: ["error"],
            })).turnItems.some(
              (item) => item.type === "error" && codexHistoryRefused(item.failure),
            );
          const resumed = yield* Effect.result(
            uncertainDelivery || refusedHistory
              ? Effect.fail(
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: session.driver,
                    threadId: projection.thread.id,
                    providerThreadId: providerThread.id,
                    runId,
                    cause: refusedHistory
                      ? "Refused native history"
                      : "Uncertain native history injection",
                  }),
                )
              : session.resumeThread({
                  providerThread,
                  threadId: projection.thread.id,
                  modelSelection,
                  runtimePolicy: resolvedRuntimePolicy,
                  hasTurns: projection.attempts.some(
                    (source) =>
                      source.providerThreadId === providerThread.id &&
                      source.nativeThreadId === providerThread.nativeThreadRef?.nativeId,
                  ),
                  copyWhenHeld: true,
                }),
          );
          if (resumed._tag === "Success") {
            // ACP cannot truncate a conversation, and Claude starts over when a chat goes back to
            // its first message. Rollback already opened a blank replacement, so deliver the
            // retained history to it exactly once.
            const nativeId = providerThread.nativeThreadRef.nativeId;
            if (
              nativeId != null &&
              resumed.success.nativeThreadRef?.nativeId === nativeId &&
              run.providerRetryContinuationOfRunId === undefined &&
              (session.driver === "claudeAgent" ||
                session.providerSession.capabilities.threads.rollbackStartsNewSession === true) &&
              projection.runs.findLast(
                (source) =>
                  source.providerThreadId === providerThread.id &&
                  source.ordinal < run.ordinal &&
                  source.startedAt !== null,
              )?.status === "rolled_back" &&
              !projection.attempts.some(
                (source) =>
                  source.providerThreadId === providerThread.id &&
                  source.nativeThreadId === nativeId,
              ) &&
              !projection.contextHandoffs.some(
                (handoff) =>
                  handoff.toProviderThreadId === providerThread.id &&
                  handoff.delivery?.nativeThreadId === nativeId,
              ) &&
              (needsForkHistory ||
                runsToRetell(run, projection).length > 0 ||
                // An imported chat's messages have no run.
                (projection.thread.historyOrigin === "v1_import" &&
                  !handoffs.some((handoff) => handoff.targetRunId === run.id)))
            )
              return yield* recoverWithHandoff(resumed.success);
            return resumed.success;
          }

          const resumeFailure = startFailure(resumed.failure);
          // Automatic retries resume the existing native transcript only. An
          // uncertain resume needs a person, since replay into a fresh thread
          // could repeat a tool whose side effect completed before the failure.
          if (
            (firstTurn && onlyInAgentSession(projection.thread, providerThread)) ||
            run.providerRetryContinuationOfRunId !== undefined ||
            resumeFailure.class === "usage_limit" ||
            lostConnection(resumeFailure) ||
            // A busy computer can take too long to load a conversation once. A fresh one would
            // know it by a summary only, so that waits for a second try.
            (input.willRetry === true &&
              isUnansweredStart(resumed.failure) &&
              !failsAgain(resumed.failure, resumeFailure))
          ) {
            return yield* loadFromProvider(Effect.fail(resumed.failure));
          }
          yield* Effect.logWarning("Provider resume failed; attempting a fresh native session", {
            driver: session.driver,
            providerThreadId: providerThread.id,
            runId,
            reason: refusedHistory
              ? "refused_history"
              : uncertainDelivery
                ? "uncertain_history_delivery"
                : "resume_failed",
            errorTag: resumed.failure._tag,
          });
          return yield* recoverWithHandoff();
        });
        // The last attempt already failed the run.
        if (loadedProviderThread === undefined) return;
        yield* Fiber.interrupt(slowStartWatch);
        if (slowStart !== undefined)
          yield* writeProviderStart(
            endProviderStartItem(slowStart, "completed", yield* DateTime.now),
          );
        const missing =
          run.restartContinuationOfRunId !== undefined &&
          !resumeFellBack &&
          !run.accountMoveContinuation &&
          attempt.reason !== "steering_restart"
            ? yield* missingRestartRequest(
                run,
                projection,
                loadedProviderThread,
                session.hasRestartPrompt,
              )
            : undefined;
        const promptAttachments = missing
          ? [
              ...new Map(
                [...missing.attachments, ...providerMessage.attachments].map((file) => [
                  file.id,
                  file,
                ]),
              ).values(),
            ]
          : providerMessage.attachments;
        const projectedText = projectComposerContextForProvider({
          text: providerMessage.text,
          records: providerMessage.context?.records ?? [],
        });
        const originalUserText = linkedPeerPrompt(
          providerMessage.linkedPeer,
          projectedText,
          providerMessage.senderThreadId,
          providerMessage.senderLabel,
        );
        // A slash command works only at the start of the prompt, so nothing told once goes
        // before it either.
        const takesNotes = !promptless && !isSlashCommand(originalUserText);
        const knownModelWindow = session.getModelContextWindow?.(
          run.modelSelection,
          resolvedRuntimePolicy.cwd,
        );
        // Only started runs reached the provider-thread update below. Queued runs and
        // failures during session setup cannot establish a new telemetry selection.
        const measuredContext = latestNativeContextUsage(projection, providerThread);
        const previousSelection =
          measuredContext?.modelSelection ??
          projection.runs.findLast(
            (source) =>
              source.ordinal < run.ordinal &&
              source.status !== "rolled_back" &&
              source.startedAt !== null &&
              source.providerThreadId === providerThread.id,
          )?.modelSelection;
        const sameSelection =
          previousSelection === undefined ||
          modelSelectionsEqual(previousSelection, run.modelSelection);
        const threadUsage = loadedProviderThread.contextUsage ?? providerThread.contextUsage;
        const previousUsage = measuredContext
          ? { ...threadUsage, ...measuredContext.usage }
          : threadUsage;
        const reuseTelemetry =
          sameSelection ||
          (previousSelection !== undefined &&
            session.canReuseContextUsage?.(previousSelection, run.modelSelection) === true);

        const pendingHandoff =
          !promptless &&
          effectiveHandoffs.some(
            (handoff) =>
              handoff.delivery?.nativeThreadId !==
                loadedProviderThread?.nativeThreadRef?.nativeId ||
              handoff.delivery?.status === "pending",
          );
        if (
          (limitedSource !== undefined ||
            (pendingHandoff && !isNativeMaintenanceCommand(message))) &&
          run.providerRetryContinuationOfRunId === undefined &&
          !resumeFellBack &&
          providerThread.nativeThreadRef !== null &&
          loadedProviderThread.nativeThreadRef?.nativeId === providerThread.nativeThreadRef.nativeId
        ) {
          const usage = contextUsageForHandoff({
            sameNativeThread: true,
            sameSelection,
            reuseTelemetry,
            previousUsage,
            knownModelWindow,
          });
          const nativeContextEstimate =
            usage == null
              ? yield* projectionStore.sumTurnStartHistory(
                  input.threadId,
                  nativeContextState({
                    projection: yield* wholeHistory,
                    providerThread,
                    run,
                    nativeThreadId: loadedProviderThread.nativeThreadRef?.nativeId,
                  }).estimateHistory,
                  // Past the window its exact size changes nothing below.
                  Math.max(knownModelWindow ?? 0, UNKNOWN_CONTEXT_WINDOW),
                )
              : 0;
          const budgetInput = {
            tokenCap: DEFAULT_HANDOFF_TOKEN_CAP,
            userText: originalUserText,
            attachments: promptAttachments,
            providerThread: { ...loadedProviderThread, contextUsage: usage },
            nativeContextEstimate,
            modelContextWindow: knownModelWindow ?? usage?.maxTokens,
          };
          // A required handoff cannot reach a full returning transcript. Only
          // replace it when a fresh transcript has room for that handoff.
          const needsFreshHandoff =
            pendingHandoff &&
            handoffBudget(budgetInput) < 2_048 &&
            handoffBudget({
              ...budgetInput,
              providerThread: { ...loadedProviderThread, contextUsage: null },
              nativeContextEstimate: 0,
            }) >= 2_048;
          if (
            (limitedSource !== undefined &&
              knownModelWindow !== undefined &&
              (usage?.usedTokens ?? nativeContextEstimate) +
                Buffer.byteLength(originalUserText) +
                attachmentTokenAllowance(promptAttachments) >
                knownModelWindow) ||
            needsFreshHandoff
          ) {
            loadedProviderThread = yield* recoverWithHandoff();
            if (loadedProviderThread === undefined) return;
          }
        }
        const recoverySource =
          limitedSource !== undefined &&
          (retryLimitedRecovery ||
            effectiveHandoffs.some(
              (handoff) =>
                handoff.delivery?.nativeThreadId !==
                  loadedProviderThread.nativeThreadRef?.nativeId ||
                handoff.delivery?.status === "pending",
            ))
            ? limitedSource
            : undefined;
        const sameModelLimit =
          recoverySource?.modelSelection.model === run.modelSelection.model
            ? recoverySource.providerInstanceId === run.providerInstanceId
              ? "The last turn reached a usage limit."
              : "The previous account reached a usage limit."
            : null;
        if (!(yield* isCurrentAttemptInStatus("starting"))) {
          return;
        }
        // A permission mode picked while the program was opening counts for this turn. Looked at
        // before anything the agent is told only once is used up.
        const { runtimeMode } = yield* projectionStore.getThread(input.threadId);
        if (runtimeMode !== projection.thread.runtimeMode) return MODE_CHANGED;
        const now = yield* DateTime.now;
        const sameNativeThread =
          !resumeFellBack &&
          loadedProviderThread.nativeThreadRef?.nativeId ===
            providerThread.nativeThreadRef?.nativeId;
        // Persist before delivery. Keep this native transcript's measured
        // occupancy. A different model drops compaction telemetry and uses the
        // new window when that window is known.
        const handoffUsage = contextUsageForHandoff({
          sameNativeThread,
          sameSelection,
          reuseTelemetry,
          previousUsage,
          knownModelWindow,
        });
        const runningProviderThread: OrchestrationV2ProviderThread = {
          ...loadedProviderThread,
          contextUsage: handoffUsage,
          id: providerThread.id,
          driver: session.driver,
          providerInstanceId: run.providerInstanceId,
          providerSessionId,
          appThreadId: projection.thread.id,
          ownerNodeId: providerThread.ownerNodeId,
          firstRunOrdinal: providerThread.firstRunOrdinal ?? run.ordinal,
          lastRunOrdinal: run.ordinal,
          handoffIds: providerThread.handoffIds,
          forkedFrom: providerThread.forkedFrom,
          status: "active",
          createdAt: providerThread.createdAt,
          updatedAt: now,
        };
        const carriedTasks = takesNotes ? resultsForNextTurn(projection) : [];
        const carriedTaskIds = carriedTasks.map((task) => task.id);
        // Opening a session can take long enough for a stopped task to report before
        // we even commit this run. Remember what this prompt actually says.
        const carriedStopTaskIds = carriedTasks.flatMap((task) =>
          "stopping" in task ? [task.id] : [],
        );
        // A retry can quote the original wake inside a new system message. Keep ownership
        // of those results on this run, but don't prepend them to the prompt again.
        const repeated =
          carriedTaskIds.length &&
          run.carriesRequestOfRunId &&
          attempt.reason !== "steering_restart"
            ? projection.runs.find((source) => source.id === run.carriesRequestOfRunId)
            : undefined;
        const repeatedWake =
          repeated === undefined
            ? undefined
            : (yield* projectionStore.getThreadRecords(input.threadId, ["messages"], {
                messageIds: [repeated.userMessageId],
              })).messages.find((source) => source.id === repeated.userMessageId)
                ?.delegatedCompletion;
        const runningRun: OrchestrationV2Run = {
          ...run,
          status: "running",
          startedAt: run.startedAt ?? now,
          ...(carriedTaskIds.length ? { carriedTaskIds } : {}),
          ...(carriedStopTaskIds.length ? { carriedStopTaskIds } : {}),
        };
        const runningAttempt: OrchestrationV2RunAttempt = {
          ...attempt,
          ...(run.providerRetryContinuationOfRunId === undefined
            ? {}
            : { providerStartRequested: false }),
          ...(runningProviderThread.nativeThreadRef?.nativeId == null
            ? {}
            : { nativeThreadId: runningProviderThread.nativeThreadRef.nativeId }),
          status: "running",
          startedAt: now,
        };
        const runningRootNode: OrchestrationV2ExecutionNode = {
          ...rootNode,
          status: "running",
          startedAt: now,
        };
        const events: Array<OrchestrationV2DomainEvent> = [
          {
            id: yield* idAllocator.allocate.event({
              threadId: projection.thread.id,
              providerSessionId,
            }),
            type: "provider-session.updated",
            threadId: projection.thread.id,
            driver: session.driver,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: session.providerSession,
          },
          {
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "provider-thread.updated",
            threadId: projection.thread.id,
            driver: session.driver,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: runningProviderThread,
          },
          ...(nativeForkTransfer === undefined || runningProviderThread.nativeThreadRef === null
            ? []
            : [
                {
                  id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                  type: "context-transfer.updated" as const,
                  threadId: projection.thread.id,
                  runId: run.id,
                  driver: session.driver,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...nativeForkTransfer,
                    targetProviderInstanceId: run.providerInstanceId,
                    targetRunId: run.id,
                    status: "consumed" as const,
                    resolution: {
                      strategy: "native_fork" as const,
                      providerThreadRef: runningProviderThread.nativeThreadRef,
                    },
                    error: null,
                    updatedAt: now,
                    consumedAt: now,
                  },
                },
              ]),
          {
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "run.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: runningRun,
          },
          {
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "run-attempt.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: runningAttempt,
          },
          {
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "node.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: runningRootNode,
          },
        ];
        if (recoverySource !== undefined) {
          events.push({
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "turn-item.updated",
            threadId: projection.thread.id,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: idAllocator.derive.runSignalTurnItem({ runId, signal: "limit-context-recovery" }),
              threadId: projection.thread.id,
              runId,
              nodeId: rootNode.id,
              providerThreadId: providerThread.id,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: Math.max(0, ...projection.turnItems.map((item) => item.ordinal)) + 1,
              status: "completed",
              title: "Context recovery",
              type: "system_notice",
              message: `${sameModelLimit ?? `${recoverySource.modelSelection.model} reached a usage limit.`} Using ${run.modelSelection.model} to summarize context. The full conversation remains saved. You can retrieve omitted history from this chat.`,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });
        }
        const leftOutServers = Option.isNone(mcpSessions)
          ? undefined
          : (yield* mcpSessions.value.read(projection.thread.id))?.tools?.leftOut;
        const leftOut = leftOutNotices(projection.thread.id, leftOutServers ?? []);
        for (const [index, message] of leftOut.notices.entries()) {
          events.push({
            id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
            type: "turn-item.updated",
            threadId: projection.thread.id,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: idAllocator.derive.runSignalTurnItem({
                runId,
                signal: `mcp-server-left-out:${index}`,
              }),
              threadId: projection.thread.id,
              runId,
              nodeId: rootNode.id,
              providerThreadId: providerThread.id,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: Math.max(0, ...projection.turnItems.map((item) => item.ordinal)) + 2 + index,
              status: "completed",
              title: "MCP server left out",
              type: "system_notice",
              message,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });
        }
        // A subagent whose worktree setup did not complete learns it before its task.
        const setupNotice = takesNotes
          ? workspaceSetupNotice(projection.turnItems, run.id)
          : undefined;
        // A subagent the user started has no brief from the lead: point it at the lead's chat.
        const userStartNotice = takesNotes
          ? userStartedSubagentNotice(projection.thread, projection.runs, run)
          : undefined;
        if (
          teamBoard?.needsGuidance(projection.thread.id, run.id) ||
          teamBoard?.needsLeadGuidance(projection.thread.id)
        ) {
          const { available, policy } = yield* currentAgentToolPolicyState;
          if (available && isAgentToolEnabled(policy, TEAM_BOARD_TOOL, run.providerInstanceId)) {
            yield* teamBoard.queueGuidance(projection.thread.id, run.id);
            yield* teamBoard.queueLeadGuidance(projection.thread.id, run.id);
          }
        }
        // A wake sent again names its results in its own text.
        const toldTaskIds = carriedTaskIds.filter(
          (id) =>
            !providerMessage.delegatedCompletion?.taskIds.includes(id) &&
            !repeatedWake?.taskIds.includes(id),
        );
        // Delivered once: this run's provider turn marks the work as told. A
        // restart continuation is prompted by its own text or resumes natively.
        // It is prompted when it carries more than the bare resume prompt: a
        // note, re-sent messages, or the message of a run that never started.
        const promptedContinuation =
          run.restartContinuationOfRunId !== undefined &&
          (continuesAccountMove(
            run,
            projection.runs,
            projection.attempts,
            projection.providerTurns,
          ) ||
            // Codex resumes with empty input, which would discard the restored request.
            (missing !== undefined && session.driver === "codex") ||
            carriedTaskIds.length > 0 ||
            !isBareRestartContinuePrompt(message.text) ||
            message.attachments.length > 0 ||
            isRestartNoteContinuation(
              run,
              projection.runs,
              projection.providerTurns,
              projection.attempts,
            ));
        const restartCancelledWork = pendingRestartCancelledBackgroundWork({
          runs: projection.runs,
          providerTurns: projection.providerTurns,
          messageIdsWithoutNotes: messageIdsWithoutNotes(projection.messages),
          run,
          attempts: projection.attempts,
        });
        const restartNote =
          restartCancelledWork.length === 0 || !takesNotes
            ? ""
            : restartCancelledBackgroundWorkNote(
                restartCancelledWork,
                false,
                appDurableJobs(input.threadId),
              );
        const fixedTokenCap = yield* handoffTokenCapConfig.pipe(
          Effect.orElseSucceed(() => Option.none<number>()),
        );
        const sentContext = {
          providerThread,
          run,
          nativeThreadId: runningProviderThread.nativeThreadRef?.nativeId,
          recoveringPromptOfRunId: providerMessage === message ? undefined : recoveryRun?.id,
        };
        // The runs at hand answer for the session the chat last used. For another one, look at
        // every run that went to this provider thread, if any did.
        const sentHistory =
          sentContext.nativeThreadId !== providerThread.nativeThreadRef?.nativeId &&
          projection.attempts.some(
            (source) => source.providerThreadId === providerThread.id && source.runId !== run.id,
          )
            ? yield* wholeHistory
            : projection;
        const {
          deliveredItemIds,
          coveredItemIds,
          acceptedAttempts,
          nativeInputRunIds,
          legacyInputRunIds,
          missedRuns,
          missedRunIds,
          untoldRunIds,
        } = nativeContextState({ ...sentContext, projection: sentHistory });
        // What a Stop cut before the agent read it is still in the chat, so it goes along once.
        // So does what a restarted turn was to repeat when that turn never got its prompt.
        // A handoff from another session, or a rebuilt one, already holds it.
        const stoppedRunIds: Array<OrchestrationV2Run["id"]> = [];
        const startedBefore = (runs: ReadonlyArray<OrchestrationV2Run>, ordinal: number) =>
          runs.filter(
            (source) =>
              source.ordinal < ordinal &&
              source.startedAt !== null &&
              source.status !== "rolled_back",
          );
        // Told with a message since taken back, or with a prompt that was dropped, is not told.
        const untoldBy = new Set([
          ...projection.runs.flatMap((source) =>
            source.status === "rolled_back" ? [source.id] : [],
          ),
          ...untoldRunIds,
        ]);
        const toldLater = (item: Extract<OrchestrationV2TurnItem, { type: "user_message" }>) =>
          item.steerDeliveryRunId !== undefined && !untoldBy.has(item.steerDeliveryRunId);
        const wasStopped = (source: OrchestrationV2Run) =>
          source.status === "interrupted" ||
          source.status === "failed" ||
          source.status === "cancelled";
        let earlier = startedBefore(projection.runs, run.ordinal);
        let readAll = false;
        for (let source = earlier.pop(); source !== undefined; source = earlier.pop()) {
          if (wasStopped(source)) {
            if (source.providerThreadId === providerThread.id) stoppedRunIds.push(source.id);
            continue;
          }
          // Commands between the Stop and this message took nothing along.
          const { ordinal, status, userMessageId } = source;
          if (status !== "completed" || !earlier.some(wasStopped)) break;
          const { messages } = yield* projectionStore.getThreadRecords(
            input.threadId,
            ["messages"],
            { messageIds: [userMessageId] },
          );
          const sent = messages.find((candidate) => candidate.id === userMessageId);
          if (sent === undefined || !isSlashCommand(sent.text) || fromLinkedChat(sent)) break;
          if (readAll) continue;
          // What was read for this start leaves out most finished runs.
          const { runs } = yield* projectionStore.getThreadRecords(input.threadId, ["runs"]);
          earlier = startedBefore(runs, ordinal);
          readAll = true;
        }
        const cutMessages =
          stoppedRunIds.length === 0 ||
          !takesNotes ||
          overview ||
          resumeFellBack ||
          recoverySource !== undefined ||
          (run.restartContinuationOfRunId !== undefined &&
            isBareRestartContinuePrompt(message.text))
            ? []
            : (yield* projectionStore.getThreadRecords(input.threadId, ["turnItems"], {
                turnItemRunIds: stoppedRunIds,
                turnItemTypes: ["user_message"],
                turnItemStatuses: untoldBy.size === 0 ? ["cancelled"] : ["cancelled", "completed"],
              })).turnItems.flatMap((item) =>
                item.type === "user_message" &&
                (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer") &&
                item.createdBy !== "system" &&
                (item.status === "cancelled" || item.steerDeliveryRunId !== undefined) &&
                // A command's turn may have brought it as history.
                !coveredItemIds.has(item.id) &&
                !toldLater(item)
                  ? [item]
                  : [],
              );
        const cut = withUnreadMessages("", cutMessages);
        // Providers that report their window only after a turn (ACP, Codex) start a fresh
        // handoff thread knowing nothing; what the instance reported before stands in.
        const modelContextWindow =
          knownModelWindow ??
          (handoffUsage !== null || reuseTelemetry ? previousUsage?.maxTokens : undefined) ??
          (effectiveHandoffs.length === 0
            ? undefined
            : yield* (
                projectionStore.getReportedContextWindow?.(run.providerInstanceId) ??
                  Effect.succeed(undefined)
              ));
        const tokenCap = Option.getOrElse(fixedTokenCap, () =>
          scaledHandoffTokenCap(modelContextWindow),
        );
        // What a move to another model adds to the history: the outgoing model's brief and
        // the workspace. A merge-back carries history only. Read once, whatever the number of
        // delivery attempts.
        const switchHandoffs = effectiveHandoffs.filter(
          (handoff) =>
            handoff.targetRunId === run.id &&
            handoff.transferId != null &&
            handoff.strategy !== "fork_delta_summary",
        );
        const handoffBrief = yield* Effect.cached(
          switchHandoffs.length === 0 ||
            Option.isNone(handoffBriefs) ||
            switchHandoffs.some((handoff) => handoff.brief !== undefined)
            ? Effect.succeed(Option.none<HandoffBriefService.HandoffBrief>())
            : handoffBriefs.value.take({
                threadId: input.threadId,
                targetInstanceId: run.providerInstanceId,
                deadlineMs: briefDeadlineMs,
              }),
        );
        const handoffWorkspace = yield* Effect.cached(
          switchHandoffs.length === 0
            ? Effect.succeed("")
            : Effect.gen(function* () {
                const cwd = resolvedRuntimePolicy.cwd ?? projection.thread.worktreePath;
                const status =
                  cwd === null || Option.isNone(git)
                    ? undefined
                    : Option.getOrUndefined(
                        yield* git.value.statusDetailsLocal(cwd, { includeDivergence: false }).pipe(
                          Effect.timeoutOption(HANDOFF_GIT_STATUS_TIMEOUT),
                          Effect.orElseSucceed(() => Option.none()),
                        ),
                      );
                return renderHandoffWorkspace({
                  branch: status?.branch ?? projection.thread.branch,
                  worktreePath: projection.thread.worktreePath,
                  folder: cwd,
                  status:
                    status?.isRepo === true
                      ? {
                          files: status.workingTree.files.map((file) => file.path),
                          insertions: status.workingTree.insertions,
                          deletions: status.workingTree.deletions,
                        }
                      : null,
                  changedFiles: [
                    ...new Set(
                      switchHandoffs.flatMap((handoff) => handoff.history?.changedFiles ?? []),
                    ),
                  ],
                  pendingWork: switchHandoffs.flatMap(
                    (handoff) => handoff.history?.pendingWork ?? [],
                  ),
                });
              }),
        );
        // Replacing a native thread clears its usage, not the selected model's capacity.
        const budgetProviderThread = {
          ...runningProviderThread,
          contextUsage: handoffUsage,
        };
        const nativeContextEstimate = sameNativeThread
          ? Effect.flatMap(wholeHistory, (history) =>
              projectionStore.sumTurnStartHistory(
                input.threadId,
                nativeContextState({ ...sentContext, projection: history }).estimateHistory,
                // Past the window its exact size changes nothing in the budget.
                Math.max(
                  modelContextWindow ?? 0,
                  handoffUsage?.maxTokens ?? 0,
                  UNKNOWN_CONTEXT_WINDOW,
                ),
              ),
            )
          : Effect.succeed(0);
        // They stand in this prompt itself, with their files.
        const cutItemIds = new Set(cutMessages.map((item) => item.id));
        const missedItems =
          overview ||
          resumeFellBack ||
          missedRunIds.size === 0 ||
          // Text ahead of a slash command would make it plain words. The runs stay missed, so
          // the next message brings them.
          (session.injectHistory === undefined && isSlashCommand(originalUserText))
            ? []
            : (yield* projectionStore.getTurnStartHistory(input.threadId, [
                ...missedRunIds,
              ])).filter(
                (item) =>
                  item.runId !== null &&
                  missedRunIds.has(item.runId) &&
                  !cutItemIds.has(item.id) &&
                  !(item.type === "user_message" && toldLater(item)) &&
                  !coveredItemIds.has(item.id) &&
                  historicalMessage(item) !== null,
              );
        const runningWrite = yield* eventSink.writeIfRunCurrent({
          threadId: projection.thread.id,
          runId: run.id,
          activeAttemptId: attempt.id,
          expectedStatus: "starting",
          // From here on a stricter mode stops the turn.
          expectedRuntimeMode: runtimeMode,
          events,
        });
        if (!runningWrite.committed) {
          const current = yield* projectionStore.getThread(input.threadId);
          return current.runtimeMode === runtimeMode ? undefined : MODE_CHANGED;
        }
        // Told only once, so used up only now that this start is the one that runs.
        leftOut.told();
        // A new session gets the current rules; only an existing session
        // needs a notice to supersede its earlier subagent policy.
        const returnSubagentsNotice = takesNotes
          ? chatControls.takeSubagentNotice(
              projection.thread.id,
              projection.thread.activeProviderThreadId !== null,
            )
          : null;
        const subagentsNoticeLine =
          returnSubagentsNotice !== null
            ? `${chatControls.subagentsEnabled(projection.thread.id) ? SUBAGENTS_ON_USER_LINE : SUBAGENTS_OFF_USER_LINE}\n`
            : "";
        const userText =
          (missing === undefined
            ? ""
            : `${missing.lost ? "The saved chat lacks this request. Check what ran before repeating work." : "This request may not have reached you. If it is in your chat already, don't start it again."}\n${missing.text}\n\n`) +
          (cutMessages.length === 0
            ? ""
            : projectComposerContextForProvider({
                text: cut.text,
                records: cut.context?.records ?? [],
              })) +
          (toldTaskIds.length
            ? `${delegatedCompletionWakeDetail(toldTaskIds, carriedTasks, teamBoard?.completion)}\n\n`
            : "") +
          (setupNotice === undefined ? "" : `${setupNotice}\n\n`) +
          (userStartNotice === undefined ? "" : `${userStartNotice}\n\n`) +
          subagentsNoticeLine +
          (recoverySource !== undefined
            ? [
                sameModelLimit
                  ? `${sameModelLimit} Recover context here using ${run.modelSelection.model}.`
                  : `The previous model (${recoverySource.modelSelection.model}) reached its usage limit. Recover context using the selected model (${run.modelSelection.model}); do not ask the previous model to summarize.`,
                "Use the historical context and its t3_thread_read recovery references to recover omitted details as needed. Write a concise continuation summary preserving the user's goals, constraints, decisions, changes, and unfinished work.",
                message.attachments.length === 0 &&
                originalUserText.trim().toLowerCase() === "/compact"
                  ? "The user requested compaction. Reply with the summary and wait for the next request."
                  : providerMessage.linkedPeer === undefined &&
                      providerMessage.senderLabel === undefined
                    ? `Then continue with the user's request:\n${originalUserText}`
                    : originalUserText,
              ].join("\n\n")
            : originalUserText);
        // The timeline row says the brief came along.
        const labelHandoffItemsWithBrief = (brief: HandoffBriefService.HandoffBrief) =>
          Effect.gen(function* () {
            const handoffIds = new Set(switchHandoffs.map((handoff) => handoff.id));
            const items = projection.turnItems.flatMap((item) =>
              item.type === "handoff" &&
              handoffIds.has(item.contextHandoffId) &&
              item.brief === undefined
                ? [item]
                : [],
            );
            if (items.length === 0) return;
            const updatedAt = yield* DateTime.now;
            const events: Array<OrchestrationV2DomainEvent> = [];
            for (const item of items)
              events.push({
                id: yield* idAllocator.allocate.event({ threadId: projection.thread.id }),
                type: "turn-item.updated",
                threadId: projection.thread.id,
                runId: run.id,
                ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: updatedAt,
                payload: {
                  ...item,
                  brief: { providerInstanceId: brief.providerInstanceId, model: brief.model },
                  updatedAt,
                },
              });
            yield* eventSink.write({ events });
          });
        // The event worker retains this callback for the turn's lifetime. Keep its
        // closure separate from the startup projection.
        const inlinePromptSettlement = makeInlinePromptSettlement();
        const startWithHandoffs = (
          turnInput: Parameters<typeof session.startTurn>[0],
          compact = false,
        ) =>
          Effect.gen(function* () {
            // A failed turn/start can leave the requested turn absent from
            // native history even when its preceding handoff was injected.
            const retryHandoff =
              missedItems.length === 0
                ? []
                : [
                    yield* contextHandoffService.prepareProviderHandoff({
                      threadId: projection.thread.id,
                      targetRunId: run.id,
                      transferId: null,
                      fromProviderThreadIds: [providerThread.id],
                      toProviderThreadId: providerThread.id,
                      fromProviderInstanceId: run.providerInstanceId,
                      toProviderInstanceId: run.providerInstanceId,
                      coveredRunOrdinals: {
                        from: missedRuns[0]!.ordinal,
                        to: missedRuns.at(-1)!.ordinal,
                      },
                      strategy: "delta_since_target_last_seen",
                      items: missedItems,
                      runs: projection.runs,
                      createdAt: yield* DateTime.now,
                    }),
                  ];
            const brief = Option.getOrUndefined(yield* handoffBrief);
            const workspace = yield* handoffWorkspace;
            const persist = persistHandoffDelivery(run, retryHandoff[0]?.id);
            const deliver = (handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>) =>
              deliverContextHandoffs({
                handoffs,
                brief,
                workspace,
                deferInline: compact && recoverySource === undefined,
                advertisedCommandNames:
                  runningProviderThread.nativeThreadRef?.nativeId == null
                    ? undefined
                    : session.advertisedCommandNames?.(
                        runningProviderThread.nativeThreadRef.nativeId,
                      ),
                providerThread: runningProviderThread,
                budget: Effect.gen(function* () {
                  return handoffBudget({
                    tokenCap,
                    modelContextWindow,
                    // The note is sent with the user text, so it spends the same allowance.
                    userText:
                      restartNote === ""
                        ? turnInput.message.text
                        : `${restartNote}\n\n${turnInput.message.text}`,
                    attachments: promptAttachments,
                    providerThread: budgetProviderThread,
                    nativeContextEstimate:
                      budgetProviderThread.contextUsage?.usedTokens === undefined
                        ? yield* nativeContextEstimate
                        : 0,
                  });
                }),
                alreadyDeliveredItemIds: deliveredItemIds,
                ...(session.injectHistory === undefined
                  ? {}
                  : {
                      inject: (history: ProviderAdapter.ProviderAdapterV2HistoricalContext) =>
                        session.injectHistory!({
                          providerThread: runningProviderThread,
                          ...history,
                        }),
                    }),
                persist,
              });
            // Replaying a failed run's content into the same native thread is
            // optional. When it does not fit beside the native transcript, skip it
            // rather than fail: the failed runs stay missed, so a later turn
            // replays them once the provider has compacted. Failing here would
            // add this run to the missed set and refuse every later message.
            const delivery = yield* deliver([...effectiveHandoffs, ...retryHandoff]).pipe(
              Effect.catchTags({
                ContextHandoffBudgetError: (error) =>
                  retryHandoff.length === 0
                    ? Effect.fail(error)
                    : Effect.logInfo("Skipping missed-run replay that does not fit", {
                        runId: run.id,
                        missedRunIds: [...missedRunIds],
                      }).pipe(Effect.andThen(deliver(effectiveHandoffs))),
              }),
            );
            if (delivery.briefIncluded && brief !== undefined)
              yield* labelHandoffItemsWithBrief(brief).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to label a handoff with its brief", {
                    runId: run.id,
                    cause,
                  }),
                ),
              );
            if (!(yield* isCurrentAttemptInStatus("running"))) return;
            const start =
              compact && recoverySource === undefined ? session.compactThread! : session.startTurn;
            const restore = restoreUnsentHandoffs(run.id, delivery.unsent);
            const inlineWrites =
              delivery.context !== "" ? yield* makeInlinePromptWrites(restore) : undefined;
            if (inlineWrites !== undefined) {
              // The native terminal can reach ingestion before the start call returns.
              inlinePromptSettlement.register(inlineWrites.settle);
            }
            const context = [delivery.context, restartNote]
              .filter((part) => part !== "")
              .join("\n\n");
            // A prompted continuation has no turn to resume; its text is the prompt.
            const { restartContinuationOfRunId: _resumedRunId, ...promptedInput } = turnInput;
            let offered = start !== session.startTurn || session.reportsPromptOffer !== true;
            yield* start({
              ...(promptedContinuation ? promptedInput : turnInput),
              onPromptOffer: () => {
                offered = true;
              },
              message: {
                ...turnInput.message,
                text:
                  context === ""
                    ? turnInput.message.text
                    : providerMessage.linkedPeer === undefined &&
                        providerMessage.senderLabel === undefined
                      ? `${context}\n\nUser message:\n${turnInput.message.text}`
                      : `${context}\n\n${turnInput.message.text}`,
              },
            }).pipe(
              // A pending marker would make the next turn abandon this native session, though
              // a refused prompt, or one stopped while the program was starting, never reached it.
              Effect.onExit((exit) =>
                Exit.isFailure(exit) &&
                (!offered || RunExecutionService.refusedBeforePrompt(Cause.squash(exit.cause)))
                  ? restore
                  : Effect.void,
              ),
            );
            // The provider already accepted the turn. A stale pending marker
            // can force a fresh thread later, but must not stop live ingestion.
            const recordDelivery = delivery.delivered.pipe(
              Effect.catchCause(() =>
                Effect.logWarning("Failed to record accepted context handoff delivery", {
                  runId: run.id,
                  deliveryStatus: "pending",
                }),
              ),
            );
            yield* inlineWrites?.markAccepted(recordDelivery) ?? recordDelivery;
          }).pipe(
            Effect.mapError((cause) =>
              cause._tag === "ProviderAdapterTurnStartError"
                ? cause
                : new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: session.driver,
                    threadId: projection.thread.id,
                    providerThreadId: providerThread.id,
                    runId: run.id,
                    cause,
                  }),
            ),
          );
        const deliverySession =
          promptless ||
          (effectiveHandoffs.length === 0 &&
            missedItems.length === 0 &&
            restartNote === "" &&
            !promptedContinuation)
            ? session
            : makeDeliverySession(session, startWithHandoffs);
        const linked = linksOf(projection.thread).length > 0;
        const editNote =
          !promptless && !isSlashCommand(providerMessage.text)
            ? projection.thread.linkedEditNote
            : undefined;
        const acceptsLinkContext =
          linked &&
          !promptless &&
          // A linked chat's message is never a slash command, so it gets the note too.
          (fromLinkedChat(providerMessage) || !isSlashCommand(providerMessage.text)) &&
          (run.restartContinuationOfRunId === undefined || promptedContinuation);
        const awareness = acceptsLinkContext
          ? yield* prepareThreadLinkAwareness(
              projection.thread,
              projectionStore,
              providerThread.id,
              yield* remoteLinkFileAccessForThread(
                projection.thread.id,
                providerThread.providerInstanceId,
              ),
            )
          : [];
        const attachesChat = attachedLinkTargets([message], run.id).length > 0;
        const quiet =
          acceptsLinkContext &&
          !attachesChat &&
          (message.createdBy === "user" || message.linkedPeer !== undefined)
            ? yield* eventSink
                .readQuietPeerMessages(projection.thread.id)
                .pipe(Effect.orElseSucceed(() => []))
            : [];
        const quietPrompt = quiet.length === 0 ? undefined : quietPeerPrompt(quiet);
        const linkNotes =
          awareness.length === 0 && !quietPrompt?.count && editNote === undefined
            ? undefined
            : {
                threadId: projection.thread.id,
                messageId: message.id,
                receipts: awareness.map(({ linkId, key }) => ({ linkId, key })),
                ...(quietPrompt?.count
                  ? { quietRunIds: quiet.slice(0, quietPrompt.count).map((entry) => entry.runId) }
                  : {}),
              };
        const linkWrites =
          linkNotes === undefined
            ? undefined
            : yield* makeInlinePromptWrites(
                eventSink
                  .returnThreadLink({
                    ...linkNotes,
                    ...(editNote === undefined ? {} : { linkedEditNote: editNote }),
                  })
                  .pipe(Effect.ignore({ log: "Warn" })),
              );
        const linkSession =
          linkNotes === undefined || linkWrites === undefined
            ? deliverySession
            : {
                ...deliverySession,
                startTurn: (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) =>
                  deliverySession
                    .startTurn({
                      ...turnInput,
                      message: {
                        ...turnInput.message,
                        text:
                          awareness.map((note) => note.text).join("") +
                          (editNote === undefined ? "" : linkedEditPrompt(editNote)) +
                          (quietPrompt?.count
                            ? quietHistoryFrame(quietPrompt.text, message.createdBy === "user")
                            : "") +
                          turnInput.message.text,
                      },
                    })
                    .pipe(
                      Effect.tap(() =>
                        linkWrites.markAccepted(
                          eventSink
                            .acknowledgeThreadLink({
                              ...linkNotes,
                              ...(editNote === undefined
                                ? {}
                                : { linkedEditNoteId: editNote.editId }),
                            })
                            .pipe(Effect.ignore),
                        ),
                      ),
                    ),
              };
        let boardNotices: Pick<NoticeDelivery, "takeBack"> | undefined;
        const boardSession =
          teamBoard === undefined
            ? linkSession
            : {
                ...deliverySession,
                startTurn: (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) =>
                  startTurnWithBoardNotices(
                    turnInput,
                    linkSession.startTurn,
                    teamBoard,
                    (receipt) => {
                      boardNotices = receipt;
                    },
                  ),
              };
        const cutWrites =
          cutMessages.length === 0
            ? undefined
            : yield* makeInlinePromptWrites(writeCutMessages(projection.thread.id, cutMessages));
        const cutSession =
          cutWrites === undefined
            ? boardSession
            : {
                ...boardSession,
                startTurn: (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) =>
                  boardSession
                    .startTurn(turnInput)
                    .pipe(
                      Effect.tap(() =>
                        cutWrites.markAccepted(
                          writeCutMessages(projection.thread.id, cutMessages, run.id),
                        ),
                      ),
                    ),
              };
        const notes =
          returnSubagentsNotice === null ? undefined : makeOnceTold(returnSubagentsNotice);
        const notedSession = notes?.session(cutSession) ?? cutSession;
        const currentRequestLength = requestLength(providerMessage, projectedText);
        // Cut steers can widen skill dispatch only when every cut message and the current
        // message are owner-side requests with no carried reports or notices in between.
        const cutExtendsRequest =
          cutMessages.length > 0 &&
          currentRequestLength > 0 &&
          providerMessage.senderLabel === undefined &&
          toldTaskIds.length === 0 &&
          setupNotice === undefined &&
          userStartNotice === undefined &&
          cutMessages.every(
            (item) =>
              !fromLinkedChat(item) &&
              item.senderLabel === undefined &&
              !(item.createdBy === "agent" && item.creationSource === "server"),
          );
        const start = runExecution.startRootRun({
          commandId: CommandId.make(`command:effect:provider-turn.start:${run.id}`),
          appThread: projection.thread,
          providerSessionId,
          session: Option.isNone(terminal)
            ? notedSession
            : makeTerminalGuardedSession(terminal.value, notedSession),
          run: runningRun,
          rootNode: runningRootNode,
          checkpointScope,
          providerThread: runningProviderThread,
          attempt: runningAttempt,
          attemptId: attempt.id,
          readLatestProviderTurnOrdinal: runControls.readLatestProviderTurnOrdinal,
          loadUnsettledWork: runControls.loadUnsettledWork,
          loadInheritedBackgroundTurnItems: runControls.loadInheritedBackgroundTurnItems,
          relatedThreadIds: projection.relatedThreadIds,
          relatedProviderThreadIds: projection.relatedProviderThreadIds,
          providerTurnOrdinal:
            Math.max(
              0,
              ...projection.providerTurns
                .filter((turn) => turn.providerThreadId === providerThread.id)
                .map((turn) => turn.ordinal),
            ) + 1,
          // Legacy accepted attempts have no native id. They count only before
          // a replacement, while no accepted attempt records a native identity.
          nativeThreadHasTurns:
            !overview &&
            (nativeInputRunIds.size > 0 ||
              (legacyInputRunIds.size > 0 &&
                sameNativeThread &&
                !acceptedAttempts.some((source) => source.nativeThreadId !== undefined))),
          shouldStartProviderTurn: runControls.shouldStartProviderTurn,
          shouldFinalizeRun: runControls.shouldFinalizeRun,
          ...settlePromptWith([
            ...(deliverySession === session ? [] : [inlinePromptSettlement.settle]),
            ...(linkWrites === undefined ? [] : [linkWrites.settle]),
            ...(teamBoard === undefined
              ? []
              : [
                  (promptDropped: boolean) =>
                    promptDropped ? (boardNotices?.takeBack ?? Effect.void) : Effect.void,
                ]),
            ...(cutWrites === undefined ? [] : [cutWrites.settle]),
            ...(notes === undefined ? [] : [notes.settle]),
          ]),
          hasUnpairedRunInterruptRequest: runControls.hasUnpairedRunInterruptRequest,
          message: {
            messageId: message.id,
            text: userText,
            // The messages a cut turn never read are asked for now too, unless untrusted text
            // or a non-request turn would be brought into the skill-dispatch suffix.
            requestLength: cutExtendsRequest ? userText.length : currentRequestLength,
            attachments: [...cut.attachments, ...promptAttachments],
            createdBy: message.createdBy,
            creationSource: message.creationSource,
            ...(message.scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: message.scheduledTaskId }),
            ...(message.senderThreadId === undefined
              ? {}
              : { senderThreadId: message.senderThreadId }),
          },
          modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
          ...(overview
            ? {}
            : {
                recoveryHistory: recentHistoryForRecovery(
                  projectionStore,
                  input.threadId,
                  message.id,
                ),
              }),
        });
        const providerTurn = providerSessions.holdForTurnStart(
          {
            providerSessionId,
            providerThreadId: runningProviderThread.id,
            runOrdinal: runningRun.ordinal,
          },
          start,
        );
        return notes?.start(providerTurn) ?? providerTurn;
      }).pipe(
        // Thrown errors settle the run too. Node throws when it cannot start a program for lack
        // of memory, and the run would otherwise stay on "starting" for good.
        Effect.catchDefect((defect) =>
          Effect.fail(new ProviderTurnStartError({ runId: input.runId, cause: defect })),
        ),
        Effect.catch((cause) => {
          if (input.willRetry === true || settlementAttempted) return Effect.fail(cause);
          return Effect.gen(function* () {
            // The outbox keeps the full cause only until it is pruned, so the
            // run's error item keeps its kind and redacted message.
            const rootCause = providerFailureRootCause(cause);
            yield* settleRunBeforeStart({
              signal: "provider-start-setup-failure",
              status: "failed",
              now: yield* DateTime.now,
              providerInstanceId: run.providerInstanceId,
              itemProviderThreadId: providerThread.id,
              item: {
                type: "error",
                title: "The turn could not start",
                failure: makeProviderFailure({
                  cause,
                  message:
                    knownProviderFailureMessage(cause) ??
                    rootCause.message ??
                    "The agent could not start this turn. Try again.",
                  code: rootCause.kind,
                  class: "unknown",
                }),
              },
            });
            return yield* Effect.fail(cause);
          });
        }),
      );
    });

    const abandon: ProviderTurnStartServiceV2Shape["abandon"] = ({ threadId, runId, cause }) =>
      Effect.gen(function* () {
        const { runs, attempts, nodes, turnItems } = yield* projectionStore.getThreadRecords(
          threadId,
          ["runs", "attempts", "nodes", "turnItems"],
          {
            runIds: [runId],
            attemptRunIds: [runId],
            nodeRunIds: [runId],
            turnItemRunIds: [runId],
          },
        );
        const run = runs.find((candidate) => candidate.id === runId);
        if (run?.status !== "starting" || run.activeAttemptId === null) return;
        const attempt = attempts.find((candidate) => candidate.id === run.activeAttemptId);
        const rootNode = nodes.find((candidate) => candidate.id === run.rootNodeId);
        const slowStart = openProviderStartItem(turnItems, runId);
        const now = yield* DateTime.now;
        const rootCause = providerFailureRootCause(cause);
        const item: OrchestrationV2TurnItem = {
          id:
            slowStart?.id ??
            idAllocator.derive.runSignalTurnItem({ runId, signal: "provider-start-given-up" }),
          threadId,
          runId,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: slowStart?.ordinal ?? Math.max(0, ...turnItems.map((row) => row.ordinal)) + 1,
          status: "failed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          title: "The turn could not start",
          failure: makeProviderFailure({
            cause,
            message: Predicate.isTagged(cause, "ProviderTurnControlError")
              ? "The turn before this one could not be stopped. Send your message again."
              : (knownProviderFailureMessage(cause) ??
                rootCause.message ??
                "The agent could not start this turn. Try again."),
            code: rootCause.kind,
            class: "unknown",
          }),
        };
        const ended = { status: "failed", completedAt: now } as const;
        const payloads = [
          { type: "turn-item.updated", payload: item },
          { type: "run.updated", payload: { ...run, ...ended } },
          ...(attempt === undefined
            ? []
            : [{ type: "run-attempt.updated" as const, payload: { ...attempt, ...ended } }]),
          ...(rootNode === undefined
            ? []
            : [{ type: "node.updated" as const, payload: { ...rootNode, ...ended } }]),
        ] as const;
        const events: Array<OrchestrationV2DomainEvent> = [];
        for (const event of payloads)
          events.push({
            ...event,
            id: yield* idAllocator.allocate.event({ threadId }),
            threadId,
            runId,
            ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
          });
        yield* eventSink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: run.activeAttemptId,
          expectedStatus: "starting",
          events,
        });
      }).pipe(
        repeatUntilStorageAvailable,
        Effect.provideService(ProviderStorageRetry, "until_available"),
        Effect.mapError((error) => new ProviderTurnStartError({ runId, cause: error })),
      );

    return ProviderTurnStartServiceV2.of({
      abandon,
      start: (input) =>
        Effect.gen(function* () {
          while (true) {
            // Storage cleanup removes worktrees under the same lease. Only startup
            // holds it; the provider turn runs after it is released.
            const { thread } = yield* projectionStore.getThreadRecords(input.threadId, []);
            // A successful switch changes the native session in the projection. Read it
            // again under the same lease, with the prepared copy already consumed.
            const open = Effect.gen(function* () {
              const first = yield* Effect.scoped(start(input));
              if (first !== COMPACTION_SWITCHED) return first;
              const next = yield* Effect.scoped(start(input));
              if (next === COMPACTION_SWITCHED)
                return yield* new ProviderTurnStartError({
                  runId: input.runId,
                  cause: "Repeated compaction at turn start.",
                });
              return next;
            });
            const setup =
              thread.worktreePath === null
                ? open
                : withWorkspaceLease(path.resolve(thread.worktreePath), open, "shared");
            const providerTurn = yield* Option.isSome(terminal)
              ? terminal.value.withStart(input.threadId, setup)
              : setup;
            if (providerTurn === MODE_CHANGED) continue;
            if (providerTurn !== undefined && typeof providerTurn !== "symbol") yield* providerTurn;
            return;
          }
        }).pipe(
          Effect.mapError((cause) =>
            isProviderTurnStartError(cause)
              ? cause
              : new ProviderTurnStartError({ runId: input.runId, cause }),
          ),
        ),
    });
  }),
);
