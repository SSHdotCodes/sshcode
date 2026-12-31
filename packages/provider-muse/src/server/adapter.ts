import { mcpServerVariableRecord } from "@t3tools/contracts";
import { MspError, type ProcessExit, type SendUserTurnOptions } from "@muse-code/sdk";
import {
  MUSE_DEFAULT_MODEL,
  ProviderDriverKind,
  OrchestrationV2ProviderGoal,
  OrchestrationV2ProviderGoalStatus,
  type MessageId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Notification,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderThreadNativeMetadata,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItemStatus,
  type NodeId,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
  type PlanId,
  type OrchestrationV2PlanStep,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
  type ServerProviderModel,
  type ThreadId,
} from "@t3tools/contracts";
import type { MuseSettings } from "../settings.ts";
import { museToolOutput } from "./toolImages.ts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import {
  thinkingLevelCandidates,
  thinkingFallbackNotice,
  getModelSelectionStringOptionValue,
} from "@t3tools/shared/model";
import { resolveT3McpDispatch } from "@t3tools/shared/t3McpToolPresentation";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  orchestrationInstructionsFor,
  SubagentsEnabled,
  t3InstructionTextDigest,
  t3OrchestrationSystemPrompt,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import {
  museContributorMode,
  museSelectionTransition,
  resolveMuseReasoningEffort,
} from "./modelCatalog.ts";
import {
  MUSE_MAX_PATCH_BYTES,
  MuseApproval,
  MuseCompactResult,
  MuseContextUsage,
  MuseDelta,
  MuseGoalChanged,
  MuseItemEvent,
  MuseSessionResult,
  MuseStoredOutputPage,
  MuseTokenUsageEvent,
  MuseTodoList,
  MuseRetryScheduled,
  MuseTurnCompleted,
  MuseTurnStartResult,
  MuseUserInput,
  museApprovalChoices,
  museApprovalDecision,
  museApprovalOptions,
  museIncompleteReply,
  type MuseItem,
} from "./protocol.ts";
import {
  createMuseSdkHostEffect,
  isHarmlessMuseOutput,
  isUnreadableMuseMessage,
  museApprovalMode,
  musePermissionProfile,
  museReadableParams,
  museVerbatimPath,
  museWorkspaceRoot,
  type createMuseSdkHost,
  type MuseSdkHost,
} from "./sdk.ts";
import type * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import {
  providerMessageTextWithAttachmentPaths,
  isProviderNativeImageAttachment,
} from "@t3tools/provider-core/server/attachmentPrompt";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  carriesOnAfterFailure,
  describeGoal,
  goalStoppedByFailure,
  parseGoalCommand,
} from "@t3tools/provider-core/server/goalCommand";
import {
  backgroundWorkNotification,
  type BackgroundWorkReport,
} from "@t3tools/provider-core/server/notification";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
  PROVIDER_QUIET_MS,
  providerQuietFailure,
  UNREADABLE_OUTPUT,
} from "@t3tools/provider-core/server/failure";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import { museFilePatch, museItemStatus, museToolPresentation } from "./itemPresentation.ts";

const MUSE_PROVIDER = ProviderDriverKind.make("muse");
type MuseInstructionRecord = NonNullable<
  OrchestrationV2ProviderThreadNativeMetadata["museInstructions"]
>;
/** Muse threads created before this build (written 11-29) recorded no instruction delivery. */
const MUSE_INSTRUCTION_RECORDS_SINCE = DateTime.makeUnsafe("2026-11-29T10:00:00Z");
// A reading this far below the previous one counts as a compaction Muse did not report.
const SILENT_COMPACTION_DROP_RATIO = 0.75;
const SILENT_COMPACTION_MIN_PREVIOUS_TOKENS = 20_000;

/**
 * For a runtime with no memory of the session: `held` sends nothing, `adopt` sends nothing
 * and records the current text, `send` sends it all. When in doubt it sends; one extra
 * copy is better than a conversation without its rules.
 */
const museInstructionsBaseline = (input: {
  readonly record: MuseInstructionRecord | undefined;
  readonly sessionId: string;
  readonly digest: string;
  /** The session ran a turn Muse accepted: one that completed or reported its context. */
  readonly hasEarlierTurns: boolean;
  readonly createdAt: DateTime.Utc;
}): "held" | "adopt" | "send" => {
  const { record } = input;
  // No record: a conversation from an older build holds the text already.
  if (record === undefined)
    return input.hasEarlierTurns &&
      DateTime.isLessThan(input.createdAt, MUSE_INSTRUCTION_RECORDS_SINCE)
      ? "adopt"
      : "send";
  return record.sessionId === input.sessionId &&
    record.compacted !== true &&
    record.digest === input.digest
    ? "held"
    : "send";
};
// Setting the standing effort is best effort; a host that never answers must not hold the turn.
const STANDING_EFFORT_TIMEOUT = "5 seconds";
const isOpenSessionError = Schema.is(ProviderAdapter.ProviderAdapterOpenSessionError);
const isProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);

const MuseProviderCapabilitiesV2 = {
  runtimePolicy: { enforcement: "native" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    // Muse 1.2.1/1.3.0 reject tested completed-turn fork boundaries with InvalidCut.
    // Public forks use portable context handoff until native boundaries are validated.
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: true,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface MuseAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: MuseSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly modelCatalog?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly createHost?: typeof createMuseSdkHost;
  readonly requestTimeoutMs?: number;
  readonly nativeEventLogger?: ProviderEventLoggers.EventNdjsonLogger;
  /** Where a turn Muse starts on its own (a finished workflow's report) asks for its run. */
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
}

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  providerTurn: OrchestrationV2ProviderTurn;
  /** The native turn this run opened with. Its items keep their ids across a goal's rounds. */
  readonly firstNativeId: string;
  nativeId: string;
  /** Turns Muse started on its own while this run was active, which this run shows. */
  readonly joined: Set<string>;
  /**
   * Words sent into this run that Muse has not read yet, by the id they were sent with. Muse
   * reads them at its next model call, or makes a turn under that id if there is none.
   */
  readonly steers: Map<string, { readonly messageId?: MessageId; readonly rules: boolean }>;
  /** The native turns of a goal that ended in this run before `nativeId`. */
  readonly rounds: Set<string>;
  /** What the goal's ended rounds used. */
  roundsUsage?: OrchestrationV2ProviderTurn["turnTokenUsage"];
  /** Set while the run waits for Muse's next turn, until that starts or the run ends. */
  hold?: Deferred.Deferred<void>;
  readonly items: Map<string, MuseItem>;
  readonly dispatchedOutputs: Map<string, unknown>;
  readonly ordinals: Map<string, number>;
  readonly started: Map<string, DateTime.Utc>;
  readonly dirty: Set<string>;
  /** The unfinished blocks at the instant Muse scheduled a retry of this native turn. */
  retried?: { readonly turnId: string; readonly blocks: ReadonlyArray<MuseItem> };
  readonly settledRequests: Set<string>;
  readonly done: Deferred.Deferred<void>;
  todoPlanId?: PlanId;
  nextOrdinal: number;
  flushScheduled: boolean;
  interruptRequested: boolean;
  compact: boolean;
  /** When Muse last reported on this turn or asked something. */
  lastEventAt: number;
  /** The request Muse is trying again or waits for in silence, until it answers or the turn ends. */
  retry?: Pick<
    Parameters<typeof makeProviderRetryTurnItem>[0],
    "failure" | "retry" | "startedAt" | "itemOrdinal"
  >;
}

interface PendingRequest {
  readonly native:
    | { type: "approval"; value: MuseApproval }
    | { type: "question"; value: MuseUserInput };
  request: OrchestrationV2RuntimeRequest;
  node: OrchestrationV2ExecutionNode;
  item: OrchestrationV2TurnItem;
  /** What T3 answered, recorded on the request once Muse confirms it. */
  response?: Pick<OrchestrationV2RuntimeRequest, "decision" | "answers">;
  /** Whether Muse took the answers too long for its question as a message. Asked once. */
  longAnswersSent?: boolean;
}

/**
 * One native subagent's child thread. Muse 1.4.4 cannot address an inline
 * child session (`session/read` and `view/subscribe` answer sessionNotFound),
 * so the thread carries the prompt, live status (on its root node) and result.
 */
interface ChildContext {
  readonly childSessionId: string;
  readonly childThreadId: ThreadId;
  readonly appThread: OrchestrationV2AppThread;
  readonly rootNodeId: NodeId;
  readonly parentThreadId: ThreadId;
  status: OrchestrationV2TurnItemStatus;
  /** The result shown in the child thread, once the subagent settled. */
  result?: string;
}

const nativeRef = (nativeId: string) => ({
  driver: MUSE_PROVIDER,
  nativeId,
  strength: "strong" as const,
});
const recordSchema = Schema.Record(Schema.String, Schema.Unknown);
const isMuseQuota = Schema.is(
  Schema.Struct({ limitKind: Schema.String, resetsAtMs: Schema.Finite }),
);
/**
 * Muse starts a goal's next round, or a turn for words it had not read, within milliseconds.
 * A round that comes later, as the model asked for a break, gets a run of its own.
 */
const NEXT_TURN_GRACE = "2 seconds";
interface GoalCall {
  readonly method: "goal/set" | "goal/resume";
  readonly params: Record<string, unknown>;
  /** Words that go with it. */
  readonly text?: string;
}
const GOAL_CONTINUES: OrchestrationV2Notification = {
  source: { kind: "system" },
  outcome: "updated",
  summary: "Goal continues",
};
const isGoalStatus = Schema.is(OrchestrationV2ProviderGoalStatus);
const sameGoal = Schema.toEquivalence(Schema.NullOr(OrchestrationV2ProviderGoal));
const museGoal = (
  reported: typeof MuseGoalChanged.Type.goal,
): OrchestrationV2ProviderGoal | null => {
  const objective = reported?.objective.trim();
  if (!reported || !objective) return null;
  return { objective, status: isGoalStatus(reported.status) ? reported.status : "paused" };
};
/** Muse pauses the goal of a session it closes, and of one that broke off. */
const goalAfterClose = (thread: OrchestrationV2ProviderThread | undefined) =>
  thread?.goal?.status === "active" ? { goal: { ...thread.goal, status: "paused" as const } } : {};
// Notifications that only add detail. A malformed one is skipped instead of ending the session.
const INFORMATIONAL_NOTIFICATIONS = new Set([
  "session/contextUsage",
  "session/tokenUsage",
  "session/todoListChanged",
  "session/goalChanged",
  "turn/retryScheduled",
  "turn/modelRetryScheduled",
]);
// Tools whose results already show as their own rows: T3's todo list and question
// rows, and the workflow item a `workflow` call launches.
/** Items only a model's answer starts. */
const MUSE_MODEL_OUTPUT = new Set([
  "agentMessage",
  "reasoning",
  "toolCall",
  "subagent",
  "workflow",
]);
/** Items the model is still writing. While any other item runs, silence means work. */
const MUSE_MODEL_TEXT = new Set(["userMessage", "agentMessage", "reasoning"]);
const TOOLS_WITH_NATIVE_ROWS = new Set([
  "write_todos",
  "request_user_input",
  "workflow",
  "subagent_spawn",
]);
/** Items that repeat what the row of the subagent or command they belong to says. */
const REPEATED_ITEMS = new Set(["subagentResult", "backgroundTerminalCompletion"]);
/** Muse excludes both subagents and workflow children from the main turn's totals. */
function hasSubagents(turn: ActiveTurn) {
  for (const item of turn.items.values()) {
    if (item.kind === "subagent" || (item.kind === "workflow" && item.children?.length))
      return true;
  }
  return false;
}
/** Tool calls that go on after their turn: a command that takes longer, and a watch. */
const LASTING_TOOLS = new Set(["bash", "monitor"]);
const decodeLastingArgs = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      command: Schema.optional(Schema.String),
      description: Schema.optional(Schema.String),
    }),
  ),
);
/** What a piece of Muse's background work is, and what it is called while the chat waits for it. */
const backgroundWork = (item: MuseItem) => {
  if (item.kind !== "toolCall")
    return {
      kind: item.kind === "subagent" ? ("subagent" as const) : ("background_task" as const),
      label: item.objective ?? item.entryId ?? item.fallbackText,
    };
  const { command, description } = Option.getOrElse(decodeLastingArgs(item.args), () => ({
    command: undefined,
    description: undefined,
  }));
  return item.tool === "monitor"
    ? { kind: "monitor" as const, label: description ?? command }
    : { kind: "command" as const, label: command };
};
/** Muse refuses a longer text of the user's own in an answer. */
const MUSE_FREE_TEXT_LIMIT = 500;
const LONG_ANSWER_SENT_NOTE = "… (cut here; my full answer is in the message I just sent)";
const LONG_ANSWER_CUT_NOTE = "… (cut here; ask me for the rest)";
const responseAnswerSchema = Schema.Union([Schema.String, Schema.Array(Schema.String)]);

/** One scoped Muse host owns one native session; the orchestrator owns app runs and queuing. */
export const makeMuseAdapterV2 = Effect.fn("makeMuseAdapterV2")(function* (
  options: MuseAdapterV2Options,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const providerHost = yield* ProviderHost.ProviderHost;
  const prepareChatEnvironment = yield* ProviderHost.chatEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const agentScope = yield* AgentScope;

  const protocolError = (detail: string, payload?: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: MUSE_PROVIDER,
      detail,
      ...(payload === undefined ? {} : { payload }),
    });
  const runtimeInstructions = buildRuntimeInstructions({
    harness: "Muse Code",
    machineInstructions: providerHost.machineInstructions?.(options.instanceId, MUSE_PROVIDER),
  });
  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: MUSE_PROVIDER,
    getCapabilities: () => Effect.succeed(MuseProviderCapabilitiesV2),
    planSelectionTransition: (transition) => Effect.succeed(museSelectionTransition(transition)),
    openSession: Effect.fn("MuseAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      if (!options.settings.enabled) return yield* protocolError("Muse Code is disabled");
      if (input.runtimePolicy.interactionMode === "plan")
        return yield* protocolError("Muse Code does not support dedicated Plan mode");
      const scope = yield* Effect.scope;
      const { environment: chatEnvironment, routeBinding } = ProviderHost.takeRouteBinding(
        yield* prepareChatEnvironment({
          instanceId: options.instanceId,
          driver: MUSE_PROVIDER,
          threadId: input.threadId,
          model: input.modelSelection.model,
          environment: options.environment,
        }),
      );
      // Muse rejects non-canonical workspace roots (for example macOS /tmp) and
      // reports canonical paths in approvals, so resolve symlinks once here.
      const requestedCwd = input.runtimePolicy.cwd ?? providerHost.paths.cwd;
      const cwd = yield* fileSystem
        .realPath(requestedCwd)
        .pipe(Effect.orElseSucceed(() => requestedCwd));
      const workspaceRoot = yield* museWorkspaceRoot(cwd);
      const now = yield* DateTime.now;
      let session: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: MUSE_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities: MuseProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >();
      type Inbox =
        | { type: "notification"; method: string; params: unknown; epoch: number }
        | { type: "failure"; cause: unknown; epoch: number }
        | { type: "flush"; turn: ActiveTurn };
      const inbox = yield* Queue.unbounded<Inbox>();
      const commands = yield* Semaphore.make(1);
      const eventPermit = yield* Semaphore.make(1);
      let host: MuseSdkHost;
      let hostUnit: string | undefined;
      let hostEpoch = 0;
      let closed = false;
      let broken = false;
      let nativeSessionId: string | undefined;
      let thread: OrchestrationV2ProviderThread | undefined;
      let active: ActiveTurn | undefined;
      // The last finished turn, so context usage reported after it still lands on it.
      let lastProviderTurn: OrchestrationV2ProviderTurn | undefined;
      const agentEndedAt = new Map<string, DateTime.Utc>();
      // "default" is the catalog's default model, from the provider snapshot. Without
      // one, Muse keeps whatever model the session already runs.
      const resolveModel = Effect.fnUntraced(function* (selection: ModelSelection) {
        if (selection.model !== MUSE_DEFAULT_MODEL) return selection.model;
        const catalog = options.modelCatalog ? yield* options.modelCatalog : [];
        return catalog.find((model) => model.isDefault && !model.isCustom)?.slug;
      });
      const pending = new Map<RuntimeRequestId, PendingRequest>();
      const seenTerminals = new Set<string>();
      // Workflows and subagents that outlive their turn, by item id, with the turn that owns them.
      const observedChildren = new Map<string, ActiveTurn>();
      // Native subagents' child threads, by subagent item id.
      const childrenByItemId = new Map<string, ChildContext>();
      // Titles per native subagent and workflow child attempt; later revisions drop the label.
      const agentTitles = new Map<string, string>();
      // Background work that finished since the last turn, reported to the turn Muse starts for it.
      const finishedBackground: Array<BackgroundWorkReport> = [];
      // Words of a stopped run that Muse would not give back. They must not start it again.
      const stoppedSteers = new Set<string>();
      // Muse has no developer prompt channel, so T3's instructions ride a user turn.
      // Whether the session holds them: undefined until a turn reads the thread's record.
      let instructionsHeld: boolean | undefined;
      // The record this runtime last wrote; every provider-thread update carries it.
      let instructionRecord: MuseInstructionRecord | undefined;
      // Compactions seen, so a delivery that raced one keeps its mark.
      let compactions = 0;
      const countedCompactions = new Set<string>();
      // The delivered text's digest without the bot block, to spot a settings change.
      let deliveredRulesDigest: string | undefined;
      // The last live context reading, to spot a compaction Muse did not report.
      let lastUsedTokens: number | undefined;
      // Readings count once this runtime started a turn; resume and setup report nothing new.
      let trustedReadings = false;
      // The folder Muse works in on its own: that of the last prompt, or the one it began in.
      let promptFolder: string | undefined;
      const withNativeMetadata = (
        candidate: OrchestrationV2ProviderThread,
      ): OrchestrationV2ProviderThread => ({
        ...candidate,
        nativeMetadata: {
          ...candidate.nativeMetadata,
          ...(instructionRecord === undefined ? {} : { museInstructions: instructionRecord }),
          ...(promptFolder === undefined ? {} : { museFolder: promptFolder }),
        },
      });
      /** The next prompt resends everything; the caller publishes the thread. */
      const markInstructionsCompacted = () => {
        compactions++;
        instructionsHeld = false;
        if (nativeSessionId !== undefined)
          instructionRecord = { sessionId: nativeSessionId, compacted: true };
      };
      // The session's standing reasoning effort, as last set by this host.
      const reportedEfforts = new Set<string>();
      let standingEffort: string | undefined;
      // A turn Muse started on its own, held until the continuation run T3 opens for it takes it.
      let wake:
        | {
            readonly nativeId: string;
            readonly startedAt: DateTime.Utc;
            /** Turns Muse started after it, before a run took it. Their events wait here too. */
            readonly later: Set<string>;
            readonly events: Array<[string, unknown]>;
          }
        | undefined;
      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        Queue.offer(events, event).pipe(Effect.asVoid);
      const decode = <A, I>(schema: Schema.Codec<A, I>, data: unknown) =>
        Schema.decodeUnknownEffect(schema)(data).pipe(
          Effect.mapError((cause) => protocolError("Invalid Muse protocol response", cause)),
        );
      const request = (
        method: string,
        params: Record<string, unknown>,
        command = true,
        commandId?: string,
      ) =>
        Effect.tryPromise({
          try: () =>
            command
              ? host.connection.command(
                  method,
                  {
                    ...(nativeSessionId ? { sessionId: nativeSessionId } : {}),
                    ...museReadableParams(params),
                  },
                  {
                    ...(method === "turn/start" ? {} : { maxAttempts: 1 }),
                    ...(commandId ? { commandId } : {}),
                  },
                )
              : host.connection.request(method, {
                  ...(nativeSessionId ? { sessionId: nativeSessionId } : {}),
                  ...museReadableParams(params),
                }),
          catch: (cause) =>
            protocolError(
              cause instanceof Error && cause.message
                ? `Muse ${method} failed: ${cause.message}`
                : `Muse ${method} failed`,
              cause,
            ),
        }).pipe(
          Effect.timeout(options.requestTimeoutMs ?? 30_000),
          Effect.catchTags({
            TimeoutError: (cause) =>
              Effect.gen(function* () {
                yield* eventPermit.withPermits(1)(failHost(cause));
                return yield* protocolError(`Muse ${method} timed out; its host was closed`, cause);
              }),
          }),
        );
      const updateSession = Effect.fnUntraced(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null = null,
      ) {
        session = { ...session, status, lastError, updatedAt: yield* DateTime.now };
        yield* emit({
          type: "provider_session.updated",
          driver: MUSE_PROVIDER,
          providerSession: session,
        });
      });
      const updateThread = Effect.fnUntraced(function* (
        patch: Partial<OrchestrationV2ProviderThread>,
        sessionScoped = false,
      ) {
        if (!thread) return;
        thread = withNativeMetadata({ ...thread, ...patch, updatedAt: yield* DateTime.now });
        yield* emit({
          type: "provider_thread.updated",
          driver: MUSE_PROVIDER,
          providerThread: thread,
          ...(sessionScoped ? { sessionScoped: true as const } : {}),
        });
      });
      /** Muse took this turn's prompt: answered `turn/start` or reported on the turn. */
      const markPromptAccepted = Effect.fnUntraced(function* (turn: ActiveTurn) {
        if (turn.providerTurn.promptDropped !== true || active !== turn) return;
        const { promptDropped: _dropped, ...providerTurn } = turn.providerTurn;
        turn.providerTurn = providerTurn;
        yield* emit({
          type: "provider_turn.updated",
          driver: MUSE_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn,
        });
      });
      const itemIdentity = (turn: ActiveTurn, nativeId: string) =>
        `${options.instanceId}:${turn.input.providerThread.id}:${turn.firstNativeId}:${nativeId}`;
      const baseItem = (turn: ActiveTurn, nativeId: string, time: DateTime.Utc) => {
        if (!turn.ordinals.has(nativeId)) turn.ordinals.set(nativeId, turn.nextOrdinal++);
        if (!turn.started.has(nativeId)) turn.started.set(nativeId, time);
        const identity = itemIdentity(turn, nativeId);
        return {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: MUSE_PROVIDER,
            nativeItemId: identity,
          }),
          nodeId: idAllocator.derive.nodeFromProviderItem({
            driver: MUSE_PROVIDER,
            nativeItemId: identity,
          }),
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: nativeRef(nativeId),
          parentItemId: null,
          ordinal: turn.ordinals.get(nativeId)!,
          startedAt: turn.started.get(nativeId)!,
          updatedAt: time,
        };
      };
      const emitNotice = (turn: ActiveTurn, id: string, message: string, time: DateTime.Utc) =>
        emit({
          type: "turn_item.updated",
          driver: MUSE_PROVIDER,
          turnItem: {
            ...baseItem(turn, id, time),
            type: "system_notice",
            title: null,
            status: "completed",
            completedAt: time,
            message,
          },
        });
      const childItemIdentity = (context: ChildContext, nativeId: string) =>
        `${options.instanceId}:child:${context.childSessionId}:${nativeId}`;
      /** A subagent with a ready result has finished its work even while Muse keeps it open. */
      const itemStatus = (item: MuseItem): OrchestrationV2TurnItemStatus => {
        const status = museItemStatus(item);
        if (item.kind !== "subagent") return status;
        if (
          status === "completed" ||
          (status === "running" && item.controlStatus === "resultReady")
        )
          return !item.result?.superseded && item.result?.errorKind ? "failed" : "completed";
        return status;
      };
      const publishChildRoot = Effect.fnUntraced(function* (
        context: ChildContext,
        status: OrchestrationV2TurnItemStatus,
        time: DateTime.Utc,
      ) {
        context.status = status;
        yield* emit({
          type: "node.updated",
          driver: MUSE_PROVIDER,
          node: {
            id: context.rootNodeId,
            threadId: context.childThreadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: context.rootNodeId,
            kind: "root_turn",
            status,
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: nativeRef(context.childSessionId),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: context.appThread.createdAt,
            completedAt: status === "running" || status === "pending" ? null : time,
          },
        });
      });
      /** One synthesized conversation row in a child thread: its prompt or its result. */
      const publishChildMessage = Effect.fnUntraced(function* (
        context: ChildContext,
        role: "user" | "assistant",
        text: string,
        suffix: "prompt" | "result",
        time: DateTime.Utc,
      ) {
        const identity = childItemIdentity(context, suffix);
        const artifacts = makeSubagentConversationArtifacts({
          messageId: idAllocator.derive.messageFromProviderItem({
            driver: MUSE_PROVIDER,
            nativeItemId: identity,
          }),
          ...(role === "user" ? { senderThreadId: context.parentThreadId } : {}),
          turnItemId: idAllocator.derive.turnItemFromProviderItem({
            driver: MUSE_PROVIDER,
            nativeItemId: identity,
          }),
          threadId: context.childThreadId,
          rootNodeId: context.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: nativeRef(context.childSessionId),
          role,
          text,
          ordinal: suffix === "prompt" ? 1 : 2,
          now: time,
        });
        yield* emit({ type: "message.updated", driver: MUSE_PROVIDER, message: artifacts.message });
        yield* emit({
          type: "turn_item.updated",
          driver: MUSE_PROVIDER,
          turnItem: artifacts.turnItem,
        });
      });
      /** Creates the child thread for a native subagent the first time its session id is known. */
      const ensureChildContext = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        item: MuseItem,
        parentNodeId: NodeId,
        title: string,
        prompt: string,
        status: OrchestrationV2TurnItemStatus,
        time: DateTime.Utc,
      ) {
        const existing = childrenByItemId.get(item.itemId);
        const childSessionId = item.childSessionId;
        if (existing || !childSessionId) return existing;
        const childThreadId = idAllocator.derive.threadFromProviderThread({
          driver: MUSE_PROVIDER,
          providerInstanceId: options.instanceId,
          nativeThreadId: childSessionId,
        });
        const appThread = makeSubagentChildThread({
          parentThread: turn.input.appThread,
          childThreadId,
          parentNodeId,
          activeProviderThreadId: null,
          providerInstanceId: options.instanceId,
          modelSelection: turn.input.modelSelection,
          title,
          now: time,
          createdBy: "agent",
          creationSource: "provider",
        });
        const context: ChildContext = {
          childSessionId,
          childThreadId,
          appThread,
          rootNodeId: idAllocator.derive.nodeFromProviderItem({
            driver: MUSE_PROVIDER,
            nativeItemId: `${options.instanceId}:child:${childSessionId}:thread-root`,
          }),
          parentThreadId: turn.input.threadId,
          status,
        };
        childrenByItemId.set(item.itemId, context);
        yield* emit({ type: "app_thread.created", driver: MUSE_PROVIDER, appThread });
        yield* publishChildRoot(context, status, time);
        if (prompt) yield* publishChildMessage(context, "user", prompt, "prompt", time);
        return context;
      });
      /**
       * Shows a native subagent on its parent thread and mirrors it into a child
       * thread the user can open, like Claude's and Codex's subagents.
       */
      const publishNativeSubagent = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        item: MuseItem,
        base: ReturnType<typeof baseItem> & {
          readonly status: OrchestrationV2TurnItemStatus;
          readonly completedAt: DateTime.Utc | null;
          readonly title: string | null;
        },
        status: OrchestrationV2TurnItemStatus,
        time: DateTime.Utc,
      ) {
        const prompt = item.objective ?? item.fallbackText ?? "";
        const settled = status !== "running" && status !== "pending";
        const endKey = `subagent:${item.itemId}`;
        if (settled && !agentEndedAt.has(endKey)) agentEndedAt.set(endKey, time);
        if (!settled) agentEndedAt.delete(endKey);
        const completedAt = settled ? (agentEndedAt.get(endKey) ?? time) : null;
        if (!agentTitles.has(endKey))
          agentTitles.set(
            endKey,
            subagentThreadTitle({
              parentTitle: turn.input.appThread.title,
              prompt,
              title: item.role ?? null,
              ordinal: childrenByItemId.size + 1,
            }),
          );
        const title = agentTitles.get(endKey)!;
        const context = yield* ensureChildContext(
          turn,
          item,
          base.nodeId,
          title,
          prompt,
          status,
          time,
        );
        // Muse keeps the previous result on the item while a newer attempt runs.
        const current = item.result?.superseded ? undefined : item.result;
        const result =
          current?.text ||
          current?.summary ||
          (status === "failed" ? item.failureReason || current?.errorKind : undefined) ||
          null;
        const nativeTaskRef = item.childSessionId
          ? nativeRef(item.childSessionId)
          : nativeRef(item.subagentId ?? item.itemId);
        const nativeType = item.role?.trim();
        const subagent: OrchestrationV2Subagent = {
          id: base.nodeId,
          threadId: base.threadId,
          runId: base.runId,
          parentNodeId: turn.input.rootNodeId,
          origin: "provider_native",
          createdBy: "agent",
          driver: MUSE_PROVIDER,
          providerInstanceId: options.instanceId,
          providerThreadId: base.providerThreadId,
          childThreadId: context?.childThreadId ?? null,
          nativeTaskRef,
          prompt,
          title,
          model: null,
          ...(nativeType ? { nativeType } : {}),
          status,
          result,
          startedAt: base.startedAt,
          completedAt,
          updatedAt: time,
        };
        yield* emit({ type: "subagent.updated", driver: MUSE_PROVIDER, subagent });
        yield* emit({
          type: "node.updated",
          driver: MUSE_PROVIDER,
          node: {
            id: base.nodeId,
            threadId: base.threadId,
            runId: base.runId,
            parentNodeId: turn.input.rootNodeId,
            rootNodeId: turn.input.rootNodeId,
            kind: "subagent",
            status,
            countsForRun: false,
            providerThreadId: base.providerThreadId,
            providerTurnId: base.providerTurnId,
            nativeItemRef: nativeTaskRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: base.startedAt,
            completedAt,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: MUSE_PROVIDER,
          turnItem: {
            ...base,
            nativeItemRef: nativeTaskRef,
            type: "subagent",
            status,
            title,
            completedAt,
            subagentId: subagent.id,
            origin: "provider_native",
            driver: MUSE_PROVIDER,
            providerInstanceId: options.instanceId,
            childThreadId: subagent.childThreadId,
            prompt,
            result,
          },
        });
        if (context) {
          if (context.status !== status) yield* publishChildRoot(context, status, time);
          if (settled && result?.trim() && context.result !== result) {
            context.result = result;
            yield* publishChildMessage(context, "assistant", result, "result", time);
          }
        }
      });
      /** Lists the running background work on the thread, so it shows it still waits on it. */
      const syncBackground = Effect.fnUntraced(function* () {
        yield* updateThread({
          pendingBackgroundTasks: [...observedChildren].flatMap(([itemId, owner]) => {
            const item = owner.items.get(itemId);
            if (item === undefined) return [];
            const { kind, label } = backgroundWork(item);
            const wakes = kind === "command" ? { wakesAgent: true as const } : {};
            return [{ taskId: itemId, kind, ...wakes, ...(label ? { description: label } : {}) }];
          }),
        });
      });
      const readItemPatch = Effect.fnUntraced(function* (item: MuseItem) {
        const ref = item.patchRef;
        const sessionId = nativeSessionId;
        if (
          sessionId === undefined ||
          ref?.availability !== "available" ||
          ref.byteLen > MUSE_MAX_PATCH_BYTES
        )
          return undefined;
        // Patch reads are optional and can run while the event permit is held.
        const result = yield* Effect.tryPromise(() =>
          host.connection.request("item/readOutput", {
            sessionId,
            itemId: item.itemId,
            outputRef: ref.id,
            lengthBytes: MUSE_MAX_PATCH_BYTES,
          }),
        ).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(MuseStoredOutputPage)),
          Effect.timeoutOption("2 seconds"),
          Effect.orElseSucceed(Option.none),
        );
        if (Option.isNone(result) || !result.value.eof || result.value.offsetBytes !== 0) {
          return undefined;
        }
        const { encoding, content } = result.value;
        if (content.length > MUSE_MAX_PATCH_BYTES * 2) return undefined;
        const text =
          encoding === "base64" ? Buffer.from(content, "base64").toString("utf8") : content;
        return Buffer.byteLength(text, "utf8") <= MUSE_MAX_PATCH_BYTES
          ? museFilePatch(text, workspaceRoot)
          : undefined;
      });
      const publishItem = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        item: MuseItem,
        terminal?: OrchestrationV2TurnItem["status"],
      ) {
        // Muse's skill-reminder child runs on every model step; it is housekeeping, not work.
        if (
          item.kind === "userMessage" ||
          item.kind === "reminderChild" ||
          REPEATED_ITEMS.has(item.kind)
        )
          return;
        // A failed call keeps its row: it may have no native row to show its error.
        if (
          item.kind === "toolCall" &&
          item.tool &&
          TOOLS_WITH_NATIVE_ROWS.has(item.tool) &&
          itemStatus(item) !== "failed"
        )
          return;
        const time = yield* DateTime.now;
        const status = terminal ?? itemStatus(item);
        const wasRunning = observedChildren.has(item.itemId);
        if (item.kind === "subagent" || item.kind === "workflow" || wasRunning) {
          if (status === "running") observedChildren.set(item.itemId, turn);
          else if (observedChildren.delete(item.itemId) && active !== turn)
            finishedBackground.push({
              ...backgroundWork(item),
              outcome:
                status === "completed"
                  ? "completed"
                  : status === "cancelled"
                    ? "cancelled"
                    : "failed",
            });
          if (wasRunning !== observedChildren.has(item.itemId)) yield* syncBackground();
        }
        const streaming = status === "running";
        const base = {
          ...baseItem(turn, item.itemId, time),
          status,
          completedAt: streaming ? null : time,
          title: item.tool ?? null,
        };
        if (item.kind === "subagent") {
          yield* publishNativeSubagent(turn, item, base, status, time);
          return;
        }
        const text = item.text ?? item.summary?.join("\n") ?? item.fallbackText ?? "";
        let turnItem: OrchestrationV2TurnItem;
        if (item.kind === "agentMessage") {
          const messageId = idAllocator.derive.messageFromProviderItem({
            driver: MUSE_PROVIDER,
            nativeItemId: itemIdentity(turn, item.itemId),
          });
          const message: OrchestrationV2ConversationMessage = {
            id: messageId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: base.nodeId,
            role: "assistant",
            text,
            attachments: [],
            streaming,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: base.startedAt,
            updatedAt: time,
          };
          yield* emit({ type: "message.updated", driver: MUSE_PROVIDER, message });
          turnItem = { ...base, type: "assistant_message", messageId, text, streaming };
        } else if (item.kind === "reasoning") {
          turnItem = { ...base, type: "reasoning", text, streaming };
        } else if (item.kind === "compaction") {
          turnItem = {
            ...base,
            type: "compaction",
            driver: MUSE_PROVIDER,
            summary: text || item.reason,
          };
        } else {
          const patch =
            item.kind === "toolCall" && status === "completed"
              ? yield* readItemPatch(item)
              : undefined;
          const presentation = museToolPresentation(item, status, patch);
          const call = resolveT3McpDispatch(item.tool, item.args);
          if (
            presentation.type === "dynamic_tool" &&
            call &&
            !call.lookup &&
            (status === "completed" || status === "failed")
          ) {
            const output =
              turn.dispatchedOutputs.get(item.itemId) ??
              (yield* mcpSessions.takeToolResult(base.threadId, call.tool, call.input));
            if (output !== undefined) turn.dispatchedOutputs.set(item.itemId, output);
            turnItem = { ...base, ...presentation, output: output ?? presentation.output };
          } else if (
            presentation.type === "dynamic_tool" &&
            status === "completed" &&
            nativeSessionId &&
            item.modelVisibleContent?.length &&
            typeof presentation.output === "string"
          ) {
            const output = yield* museToolOutput(
              host.connection,
              nativeSessionId,
              item,
              presentation.output,
            );
            turnItem = { ...base, ...presentation, output };
          } else {
            turnItem = { ...base, ...presentation };
          }
        }
        yield* emit({
          type: "node.updated",
          driver: MUSE_PROVIDER,
          node: {
            id: base.nodeId,
            threadId: base.threadId,
            runId: base.runId,
            parentNodeId: turn.input.rootNodeId,
            rootNodeId: turn.input.rootNodeId,
            kind:
              item.kind === "agentMessage"
                ? "assistant_message"
                : item.kind === "reasoning"
                  ? "reasoning"
                  : "tool_call",
            status,
            countsForRun: false,
            providerThreadId: base.providerThreadId,
            providerTurnId: base.providerTurnId,
            nativeItemRef: base.nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: base.startedAt,
            completedAt: base.completedAt,
          },
        });
        yield* emit({ type: "turn_item.updated", driver: MUSE_PROVIDER, turnItem });
        if (item.kind === "workflow") yield* publishWorkflowAgents(turn, item, base, status);
      });
      /**
       * Shows each workflow child as a native subagent under the workflow row. Muse
       * reports their attempts without their conversations, so
       * they get no child thread.
       */
      const publishWorkflowAgents = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        item: MuseItem,
        workflow: { readonly id: OrchestrationV2TurnItem["id"]; readonly nodeId: NodeId },
        workflowStatus: OrchestrationV2TurnItemStatus,
      ) {
        const children = item.children ?? [];
        const latest = new Map<string, (typeof children)[number]>();
        for (const child of children) {
          const previous = latest.get(child.childId);
          if (!previous || child.attempt > previous.attempt) latest.set(child.childId, child);
        }
        for (const [index, child] of [...latest.values()].entries()) {
          const time = yield* DateTime.now;
          const base = baseItem(turn, `${item.itemId}:agent:${child.childId}`, time);
          // Muse marks a failed attempt with `failureKind`, even when its terminal is `completed`.
          const status: OrchestrationV2TurnItemStatus =
            child.terminal === "completed" && child.failureKind === undefined
              ? "completed"
              : child.terminal === "cancelled"
                ? "cancelled"
                : child.terminal !== undefined
                  ? "failed"
                  : workflowStatus !== "running"
                    ? workflowStatus
                    : child.status === "scheduled"
                      ? "pending"
                      : "running";
          const settled = status !== "running" && status !== "pending";
          // Children are re-sent on every workflow change; keep each one's first end time.
          const endKey = `${item.itemId}:${child.childId}:${child.attempt}`;
          if (settled && !agentEndedAt.has(endKey)) agentEndedAt.set(endKey, time);
          // Later revisions drop the label; keep the last one seen.
          if (child.label?.trim()) agentTitles.set(endKey, child.label.trim());
          const title = agentTitles.get(endKey) || `Agent ${index + 1}`;
          const result = child.failureReason ?? child.failureKind ?? null;
          const subagent: OrchestrationV2Subagent = {
            id: base.nodeId,
            threadId: base.threadId,
            runId: base.runId,
            parentNodeId: workflow.nodeId,
            origin: "provider_native",
            createdBy: "agent",
            driver: MUSE_PROVIDER,
            providerInstanceId: options.instanceId,
            providerThreadId: base.providerThreadId,
            childThreadId: null,
            nativeTaskRef: nativeRef(child.childId),
            prompt: title,
            title,
            model: child.modelId?.trim() || null,
            status,
            result,
            startedAt: base.startedAt,
            completedAt: settled ? (agentEndedAt.get(endKey) ?? time) : null,
            updatedAt: time,
          };
          yield* emit({ type: "subagent.updated", driver: MUSE_PROVIDER, subagent });
          yield* emit({
            type: "node.updated",
            driver: MUSE_PROVIDER,
            node: {
              id: base.nodeId,
              threadId: base.threadId,
              runId: base.runId,
              parentNodeId: workflow.nodeId,
              rootNodeId: turn.input.rootNodeId,
              kind: "subagent",
              status,
              countsForRun: false,
              providerThreadId: base.providerThreadId,
              providerTurnId: base.providerTurnId,
              nativeItemRef: subagent.nativeTaskRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: base.startedAt,
              completedAt: subagent.completedAt,
            },
          });
          yield* emit({
            type: "turn_item.updated",
            driver: MUSE_PROVIDER,
            turnItem: {
              ...base,
              nativeItemRef: subagent.nativeTaskRef,
              parentItemId: workflow.id,
              type: "subagent",
              status,
              title,
              completedAt: subagent.completedAt,
              subagentId: subagent.id,
              origin: "provider_native",
              driver: MUSE_PROVIDER,
              providerInstanceId: options.instanceId,
              childThreadId: null,
              prompt: title,
              result,
            },
          });
        }
      });
      const settleObservedChildren = Effect.fnUntraced(function* (
        status: "failed" | "cancelled" | "interrupted",
      ) {
        for (const [itemId, owner] of observedChildren) {
          const item = owner.items.get(itemId);
          if (item) yield* publishItem(owner, item, status);
        }
        observedChildren.clear();
        if (thread?.pendingBackgroundTasks?.length) yield* syncBackground();
        // Only workflow children's requests outlive a turn; they end with the workflow.
        for (const entry of pending.values()) yield* resolvePending(entry, "cancelled");
      });
      const resolvePending = Effect.fnUntraced(function* (
        entry: PendingRequest,
        status: "resolved" | "cancelled",
      ) {
        const time = yield* DateTime.now;
        entry.request = {
          ...entry.request,
          ...(status === "resolved" ? entry.response : undefined),
          status,
          resolvedAt: time,
          responseCapability: { type: "not_resumable", reason: "This Muse request has ended." },
        };
        entry.node = {
          ...entry.node,
          status: status === "resolved" ? "completed" : "cancelled",
          completedAt: time,
        };
        entry.item = {
          ...entry.item,
          status: status === "resolved" ? "completed" : "cancelled",
          completedAt: time,
          updatedAt: time,
        };
        pending.delete(entry.request.id);
        yield* emit({
          type: "runtime_request.updated",
          driver: MUSE_PROVIDER,
          threadId: input.threadId,
          runtimeRequest: entry.request,
        });
        yield* emit({ type: "node.updated", driver: MUSE_PROVIDER, node: entry.node });
        yield* emit({ type: "turn_item.updated", driver: MUSE_PROVIDER, turnItem: entry.item });
      });
      const emitRetry = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        status: "running" | "completed" | "interrupted" | "cancelled",
      ) {
        if (turn.retry === undefined) return;
        yield* emit({
          type: "turn_item.updated",
          driver: MUSE_PROVIDER,
          turnItem: makeProviderRetryTurnItem({
            driver: MUSE_PROVIDER,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: turn.input.rootNodeId,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            ...turn.retry,
            status,
            updatedAt: yield* DateTime.now,
          }),
        });
        if (status !== "running") delete turn.retry;
      });
      const reportQuietModel = Effect.fnUntraced(function* (turn: ActiveTurn) {
        if (
          active !== turn ||
          turn.interruptRequested ||
          turn.retry !== undefined ||
          pending.size > 0 ||
          turn.items
            .values()
            .some((item) => item.status === "inProgress" && !MUSE_MODEL_TEXT.has(item.kind))
        )
          return;
        turn.retry = {
          failure: providerQuietFailure(),
          startedAt: DateTime.makeUnsafe(turn.lastEventAt),
          itemOrdinal: turn.nextOrdinal++,
        };
        yield* emitRetry(turn, "running");
      });
      /** Tells the chat each time Muse waits for its model without a word. It ends nothing. */
      const followQuietModel = Effect.fnUntraced(function* (turn: ActiveTurn) {
        while (true) {
          const before = yield* Clock.currentTimeMillis;
          const left = turn.lastEventAt + PROVIDER_QUIET_MS - before;
          if (left > 0) {
            yield* Effect.sleep(left);
            // The computer slept meanwhile, which says nothing about Muse.
            const now = yield* Clock.currentTimeMillis;
            if (now - before > left + 10_000) turn.lastEventAt = now;
            continue;
          }
          const quietSince = turn.lastEventAt;
          yield* eventPermit.withPermits(1)(reportQuietModel(turn));
          while (turn.lastEventAt === quietSince) yield* Effect.sleep(4_000);
        }
      });
      const reportSteer = (
        turn: ActiveTurn,
        messageId: MessageId | undefined,
        status: "pending" | "completed" | "cancelled",
        unconfirmed = false,
      ) =>
        messageId === undefined
          ? Effect.void
          : emit({
              type: "steer.updated",
              driver: MUSE_PROVIDER,
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              messageId,
              status,
              ...(status === "completed" && !unconfirmed ? { atPromptStart: true as const } : {}),
              ...(unconfirmed ? { unconfirmed: true as const } : {}),
            });
      const endHold = (turn: ActiveTurn) => {
        const hold = turn.hold;
        delete turn.hold;
        return hold === undefined ? Effect.void : Deferred.succeed(hold, undefined);
      };
      const finish = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        status: "completed" | "cancelled" | "interrupted" | "failed",
        detail?: string,
        disposition: "reusable" | "broken" = "reusable",
        error?: typeof MuseTurnCompleted.Type.error,
      ) {
        if (active !== turn || seenTerminals.has(turn.nativeId)) return;
        seenTerminals.add(turn.nativeId);
        // A turn whose host broke may have compacted unseen.
        if (disposition === "broken") markInstructionsCompacted();
        const completedAt = yield* DateTime.now;
        for (const item of turn.items.values()) {
          // Workflows, subagents, commands and watches outlive a completed turn. A stopped or
          // failed turn ends them in T3 too, as the orchestrator stops following them.
          if (
            item.status === "inProgress" &&
            status === "completed" &&
            disposition === "reusable" &&
            (item.kind === "subagent" ||
              item.kind === "workflow" ||
              LASTING_TOOLS.has(item.tool ?? ""))
          ) {
            if (item.kind === "toolCall") {
              observedChildren.set(item.itemId, turn);
              yield* publishItem(turn, item);
              yield* syncBackground();
            }
            continue;
          }
          if (turn.dirty.has(item.itemId) || item.status === "inProgress")
            yield* publishItem(turn, item, item.status === "inProgress" ? status : undefined);
        }
        turn.dirty.clear();
        // Muse still reads these, in a turn of its own. One that died never does, and the chat
        // sends them again.
        if (disposition === "reusable")
          for (const { messageId } of turn.steers.values())
            yield* reportSteer(turn, messageId, "completed", true);
        turn.steers.clear();
        if (status !== "failed") yield* emitRetry(turn, status);
        // A workflow child's request is runless and keeps waiting after the turn ends.
        for (const entry of pending.values())
          if (entry.request.providerTurnId !== null) yield* resolvePending(entry, "cancelled");
        turn.providerTurn = { ...turn.providerTurn, status, completedAt };
        lastProviderTurn = turn.providerTurn;
        yield* emit({
          type: "provider_turn.updated",
          driver: MUSE_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
        });
        yield* updateThread({
          status: disposition === "broken" ? "error" : "idle",
          ...(disposition === "broken" ? goalAfterClose(thread) : {}),
          ...(!turn.compact && turn.providerTurn.nativeTurnRef !== null && status === "completed"
            ? { nativeConversationHeadRef: nativeRef(turn.nativeId) }
            : {}),
        });
        // A broken host fails the event queue next and the run may drop this turn's
        // updates; the session pump stores the mark while the queue is still open.
        if (disposition === "broken") yield* updateThread({}, true);
        yield* updateSession(disposition === "broken" ? "error" : "ready", detail ?? null);
        active = undefined;
        if (status === "failed") {
          // Muse puts the refusal and reset on error.quota even when the words only say to retry.
          const quota = isMuseQuota(error?.quota) ? error.quota : undefined;
          const reset =
            quota && quota.resetsAtMs > 0 ? DateTime.make(quota.resetsAtMs) : Option.none();
          const failure = makeProviderFailure({
            class:
              error?.kind === "authRequired"
                ? "authentication_error"
                : disposition === "broken"
                  ? "transport_error"
                  : quota
                    ? "usage_limit"
                    : "provider_error",
            ...(Option.isSome(reset) ? { resetAt: DateTime.formatIso(reset.value) } : {}),
            message: detail ?? "Muse turn failed.",
          });
          yield* emit({
            type: "turn.terminal",
            driver: MUSE_PROVIDER,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.input.runOrdinal,
            status,
            failure,
            failureItemOrdinal: turn.retry?.itemOrdinal ?? turn.nextOrdinal++,
            ...(turn.retry === undefined
              ? {}
              : {
                  ...(turn.retry.retry === undefined ? {} : { retry: turn.retry.retry }),
                  retryStartedAt: turn.retry.startedAt,
                }),
            threadDisposition: disposition,
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            driver: MUSE_PROVIDER,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.input.runOrdinal,
            status,
            failure: null,
            threadDisposition: disposition,
          });
        }
        yield* endHold(turn);
        yield* Deferred.succeed(turn.done, undefined);
      });
      /** Ends a run that waited for Muse's next turn. */
      const finishHeld = (turn: ActiveTurn) =>
        finish(turn, turn.interruptRequested ? "interrupted" : "completed");
      const finishIfStillHeld = (turn: ActiveTurn, hold: Deferred.Deferred<void>) =>
        eventPermit.withPermits(1)(
          Effect.suspend(() => (turn.hold === hold ? finishHeld(turn) : Effect.void)),
        );
      /** The rounds of a goal are one run, and so are a turn and the words Muse read after it. */
      const holdForNextTurn = Effect.fnUntraced(function* (turn: ActiveTurn) {
        const hold = yield* Deferred.make<void>();
        turn.hold = hold;
        turn.roundsUsage = turn.providerTurn.turnTokenUsage;
        yield* Effect.sleep(NEXT_TURN_GRACE).pipe(
          Effect.raceFirst(Deferred.await(hold)),
          Effect.andThen(finishIfStillHeld(turn, hold)),
          Effect.forkIn(scope),
        );
      });
      const failHost = Effect.fnUntraced(function* (cause: unknown) {
        if (closed || broken) return;
        broken = true;
        const rootCause = Cause.isCause(cause) ? Cause.squash(cause) : cause;
        const failure = isOpenSessionError(rootCause) ? rootCause.cause : rootCause;
        const detail = isProtocolError(failure)
          ? failure.detail
          : isUnreadableMuseMessage(failure)
            ? UNREADABLE_OUTPUT
            : failure instanceof Error
              ? failure.message
              : "Muse transport failed.";
        if (active) yield* finish(active, "failed", detail, "broken");
        else {
          yield* updateThread({ status: "error", ...goalAfterClose(thread) }, true);
          yield* updateSession("error", detail);
        }
        yield* settleObservedChildren("failed");
        yield* Queue.fail(events, protocolError(detail, cause));
        // Report the failure first; a hung host can take a while to close.
        const failed = host;
        yield* Effect.tryPromise(() => failed.close()).pipe(Effect.ignore, Effect.forkIn(scope));
      });
      const owns = (turn: ActiveTurn, turnId: string) =>
        turnId === turn.nativeId || turn.joined.has(turnId) || turn.rounds.has(turnId);
      /** Sends T3's decision for a pending approval to Muse. */
      const decideApproval = Effect.fnUntraced(function* (
        entry: PendingRequest,
        decision: ProviderApprovalDecision | undefined,
      ) {
        if (entry.native.type !== "approval") return;
        const approval = entry.native.value;
        const choice = decision && museApprovalChoices(approval).get(decision);
        if (!choice) return yield* protocolError("Muse did not offer this approval decision");
        // Recorded first: Muse can settle the approval before it acknowledges the command.
        entry.response = { decision };
        yield* request("approval/decide", {
          approvalId: approval.approvalId,
          requirementId: approval.currentRequirementId,
          choiceId: choice.choiceId,
        }).pipe(Effect.tapError(() => Effect.sync(() => delete entry.response)));
      });
      /**
       * Shows a Muse approval or question as a T3 request. A workflow child's approval
       * is runless: the turn that started the workflow may end long before the child
       * asks, and T3 keeps a runless request on the thread until Muse settles it.
       */
      const publishRequest = Effect.fnUntraced(function* (native: PendingRequest["native"]) {
        const child = native.type === "approval" && native.value.subagentOrigin !== undefined;
        const turn = child ? undefined : active;
        if (
          !thread ||
          (!child && !turn) ||
          native.value.sessionId !== nativeSessionId ||
          (turn && native.value.turnId && !owns(turn, native.value.turnId))
        )
          return;
        const nativeId =
          native.type === "approval" ? native.value.approvalId : native.value.userInputId;
        if (turn?.settledRequests.has(`${native.type}:${nativeId}`)) return;
        const previous = [...pending.values()].find(
          (entry) =>
            entry.native.type === native.type &&
            entry.request.nativeRequestRef?.nativeId === nativeId,
        );
        const providerTurnId = turn?.providerTurn.id ?? null;
        const threadId = turn?.input.threadId ?? thread.appThreadId ?? input.threadId;
        const requestId =
          previous?.request.id ??
          (yield* idAllocator.allocate
            .runtimeRequest({
              driver: MUSE_PROVIDER,
              ...(providerTurnId ? { providerTurnId } : {}),
              nativeRequestId: nativeId,
            })
            .pipe(
              Effect.mapError((cause) => protocolError("Cannot allocate Muse request", cause)),
            ));
        const time = yield* DateTime.now;
        const nodeId = idAllocator.derive.approvalNode({ requestId });
        const subject = native.type === "approval" ? native.value.subject : undefined;
        const kind = !subject
          ? "user_input"
          : subject.kind === "shell"
            ? "command"
            : subject.kind !== "fileAccess"
              ? "permission"
              : subject.access === "read"
                ? "file-read"
                : "file-change";
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId,
          providerTurnId,
          nativeRequestRef: nativeRef(nativeId),
          kind,
          status: "pending",
          responseCapability: { type: "live", providerSessionId: input.providerSessionId },
          createdAt: previous?.request.createdAt ?? time,
          resolvedAt: null,
        };
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId,
          runId: turn?.input.runId ?? null,
          parentNodeId: turn?.input.rootNodeId ?? null,
          rootNodeId: turn?.input.rootNodeId ?? nodeId,
          kind: native.type === "approval" ? "approval_request" : "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: thread.id,
          providerTurnId,
          nativeItemRef: nativeRef(nativeId),
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: runtimeRequest.createdAt,
          completedAt: null,
        };
        const latestTurn = active?.providerTurn ?? lastProviderTurn;
        const base = {
          ...(turn
            ? baseItem(turn, `request:${nativeId}`, time)
            : {
                threadId,
                runId: null,
                providerThreadId: thread.id,
                providerTurnId: null,
                nativeItemRef: nativeRef(nativeId),
                parentItemId: null,
                // Sorts after the latest turn's items.
                ordinal: previous?.item.ordinal ?? ((latestTurn?.ordinal ?? 0) + 1) * 100,
                startedAt: runtimeRequest.createdAt,
                updatedAt: time,
              }),
          id: idAllocator.derive.approvalTurnItem({ requestId }),
          nodeId,
          status: "waiting" as const,
          title: null,
          completedAt: null,
        };
        const item: OrchestrationV2TurnItem =
          native.type === "approval"
            ? {
                ...base,
                type: "approval_request",
                requestId,
                requestKind: kind === "user_input" ? "command" : kind,
                prompt:
                  native.value.subject.command ??
                  native.value.subject.path ??
                  native.value.subject.host ??
                  native.value.subject.target ??
                  native.value.toolName ??
                  "Muse requests permission",
                options: museApprovalOptions(native.value),
              }
            : {
                ...base,
                type: "user_input_request",
                requestId,
                questions: native.value.questions.map((question) => ({
                  id: question.id,
                  header: question.header || "Question",
                  question: question.question,
                  options: question.options.map((option) => ({
                    label: option.label,
                    description: option.description || option.label,
                  })),
                  multiSelect: question.selection.mode === "multiple",
                  allowCustomAnswer: true,
                  required: true,
                })),
              };
        const entry: PendingRequest = { native, request: runtimeRequest, node, item };
        pending.set(requestId, entry);
        yield* emit({
          type: "runtime_request.updated",
          driver: MUSE_PROVIDER,
          threadId,
          runtimeRequest,
        });
        yield* emit({ type: "node.updated", driver: MUSE_PROVIDER, node });
        yield* emit({ type: "turn_item.updated", driver: MUSE_PROVIDER, turnItem: item });
        yield* updateSession("waiting");
        // Muse does not give workflow children the session's allowAll mode, so in full
        // access T3 approves for them. If Muse rejects that, the request waits for the user.
        if (child && input.runtimePolicy.runtimeMode === "full-access")
          yield* decideApproval(entry, "accept").pipe(Effect.ignore, Effect.forkIn(scope));
      });
      /** Approval and question events; `turn` is undefined for a workflow child's approval. */
      const handleRequestEvent = Effect.fnUntraced(function* (
        method: string,
        params: Record<string, unknown>,
        turn: ActiveTurn | undefined,
      ) {
        switch (method) {
          case "approval/requested":
          case "approval/updated":
            if (
              method === "approval/updated" &&
              ![...pending.values()].some(
                (entry) =>
                  entry.native.type === "approval" &&
                  entry.native.value.approvalId === params.approvalId,
              )
            )
              return;
            return yield* publishRequest({
              type: "approval",
              value: yield* decode(MuseApproval, params),
            });
          case "userInput/requested":
            return yield* publishRequest({
              type: "question",
              value: yield* decode(MuseUserInput, params),
            });
          case "approval/resolved":
          case "userInput/settled": {
            const id = method === "approval/resolved" ? params.approvalId : params.userInputId;
            if (typeof id === "string")
              turn?.settledRequests.add(
                `${method === "approval/resolved" ? "approval" : "question"}:${id}`,
              );
            const entry = [...pending.values()].find(
              (candidate) => candidate.request.nativeRequestRef?.nativeId === id,
            );
            if (entry) {
              // An approval settled outside T3 still shows Muse's own decision.
              const native =
                method === "approval/resolved" && typeof params.decision === "string"
                  ? museApprovalDecision({ decision: params.decision, scope: "once" })
                  : undefined;
              if (!entry.response && native) entry.response = { decision: native };
              yield* resolvePending(entry, "resolved");
            }
            if (!pending.size) yield* updateSession(active ? "running" : "ready");
          }
        }
      });
      const handleNotification = Effect.fnUntraced(function* (method: string, data: unknown) {
        const params = yield* decode(recordSchema, data);
        if (params.sessionId !== nativeSessionId) return;
        if (method === "view/gap")
          return yield* protocolError("Muse delivery gap requires session recovery");
        if (method === "session/contextUsage") {
          const usage = yield* decode(MuseContextUsage, params);
          // A zero is a placeholder, not a size, and a reading before this runtime's first
          // turn (during resume or setup) is not live: neither changes anything, here or stored.
          if (usage.usedTokens <= 0 || !trustedReadings) return;
          const currentTurn = active?.providerTurn ?? lastProviderTurn;
          const updatedAt = DateTime.formatIso(yield* DateTime.now);
          const previous = lastUsedTokens ?? thread?.contextUsage?.usedTokens;
          lastUsedTokens = usage.usedTokens;
          if (
            previous !== undefined &&
            previous >= SILENT_COMPACTION_MIN_PREVIOUS_TOKENS &&
            usage.usedTokens < previous * SILENT_COMPACTION_DROP_RATIO
          )
            markInstructionsCompacted();
          const tokenUsage = {
            ...currentTurn?.tokenUsage,
            usedTokens: usage.usedTokens,
            maxTokens: usage.windowTokens ?? currentTurn?.tokenUsage?.maxTokens ?? undefined,
            updatedAt,
          };
          yield* updateThread({ contextUsage: tokenUsage }, !active);
          if (currentTurn) {
            const updated = { ...currentTurn, tokenUsage };
            if (active) active.providerTurn = updated;
            else lastProviderTurn = updated;
            yield* emit({
              type: "provider_turn.updated",
              driver: MUSE_PROVIDER,
              providerTurn: updated,
            });
          }
          return;
        }
        if (method === "session/goalChanged") {
          const goal = museGoal((yield* decode(MuseGoalChanged, params)).goal);
          if (!sameGoal(goal, thread?.goal ?? null)) yield* updateThread({ goal }, !active);
          if (active?.hold && !active.steers.size && goal?.status !== "active")
            yield* finishHeld(active);
          return;
        }
        const itemEvent = ["item/started", "item/updated", "item/completed"].includes(method)
          ? (yield* decode(MuseItemEvent, params)).item
          : undefined;
        // Muse compacting on its own or for T3 drops the instructions from its context.
        if (
          itemEvent?.kind === "compaction" &&
          itemEvent.status === "completed" &&
          (!itemEvent.outcome || itemEvent.outcome === "compacted") &&
          !countedCompactions.has(itemEvent.itemId)
        ) {
          countedCompactions.add(itemEvent.itemId);
          markInstructionsCompacted();
          // The next reading starts a new baseline instead of firing a second time.
          lastUsedTokens = 0;
          // A live turn's run persists it in order with the turn's other updates.
          yield* updateThread({}, !active);
        }
        if (itemEvent) {
          const owner = observedChildren.get(itemEvent.itemId);
          // A report joined to a user turn can start work that outlives both.
          if (owner && owner !== active && itemEvent.turnId && owns(owner, itemEvent.turnId)) {
            const previous = owner.items.get(itemEvent.itemId);
            if (!previous || itemEvent.revision > previous.revision) {
              owner.items.set(itemEvent.itemId, itemEvent);
              yield* publishItem(owner, itemEvent);
            }
            return;
          }
        }
        // A workflow child's approval comes under the child's own run id, during a turn
        // or after it, so it skips turn routing.
        if (params.subagentOrigin !== undefined && method.startsWith("approval/"))
          return yield* handleRequestEvent(method, params, undefined);
        // Muse may consume a steer inline, or confirm its removal without ever starting it.
        if (itemEvent?.kind === "userMessage" && itemEvent.commandId !== undefined)
          stoppedSteers.delete(itemEvent.commandId);
        if (
          (method === "turn/unqueued" || method === "turn/completed") &&
          typeof params.turnId === "string"
        )
          stoppedSteers.delete(params.turnId);
        if (
          method === "turn/started" &&
          typeof params.turnId === "string" &&
          stoppedSteers.delete(params.turnId)
        )
          // The message stays in the conversation for the next turn to read.
          return void (yield* request("turn/interrupt", { turnId: params.turnId }).pipe(
            Effect.ignore,
            Effect.forkIn(scope),
          ));
        // Muse starts a turn on its own when a workflow finishes, to report its result.
        // During a run, that run shows it. Otherwise hold it and ask the orchestrator for
        // a run; that run takes the held events, unless a user turn takes them first.
        if (
          method === "turn/started" &&
          typeof params.turnId === "string" &&
          params.turnId !== active?.nativeId &&
          params.turnId !== wake?.nativeId
        ) {
          if (active?.hold) {
            active.rounds.add(active.nativeId);
            active.nativeId = params.turnId;
            finishedBackground.length = 0;
            yield* endHold(active);
          } else if (active && !active.compact) {
            active.joined.add(params.turnId);
            // This run shows the report, so no later one names that work again.
            finishedBackground.length = 0;
          } else if (!active && wake) wake.later.add(params.turnId);
          else if (!active) {
            const held = {
              nativeId: params.turnId,
              startedAt: yield* DateTime.now,
              later: new Set<string>(),
              events: [],
            };
            wake = held;
            const notification =
              backgroundWorkNotification(finishedBackground.splice(0)) ??
              (thread?.goal?.status === "active" ? GOAL_CONTINUES : null);
            if (thread?.appThreadId && options.continuationRequests)
              yield* options.continuationRequests.offer({
                threadId: thread.appThreadId,
                providerThreadId: thread.id,
                driver: MUSE_PROVIDER,
                detail: null,
                ...(notification ? { notification } : {}),
                dispatchIfCurrent: (dispatch) =>
                  wake === held ? Effect.map(dispatch, Option.some) : Effect.succeed(Option.none()),
                clearIfCurrent: () =>
                  Effect.sync(() => {
                    if (wake === held) wake = undefined;
                  }),
              });
          }
        }
        if (wake && active?.nativeId !== wake.nativeId) {
          const turnId = typeof params.turnId === "string" ? params.turnId : itemEvent?.turnId;
          if (turnId && (turnId === wake.nativeId || wake.later.has(turnId))) {
            wake.events.push([method, data]);
            return;
          }
        }
        const turn = active;
        if (!turn) return;
        if (typeof params.turnId === "string" && !owns(turn, params.turnId) && !turn.compact)
          return;
        // Muse reporting on the turn proves it took the prompt, even before `turn/start` answers.
        if (params.turnId === turn.nativeId || itemEvent?.turnId === turn.nativeId)
          yield* markPromptAccepted(turn);
        const steerId = itemEvent?.kind === "userMessage" ? itemEvent.commandId : undefined;
        const read = steerId === undefined ? undefined : turn.steers.get(steerId);
        if (steerId !== undefined && read) {
          turn.steers.delete(steerId);
          yield* reportSteer(turn, read.messageId, "completed");
        }
        turn.lastEventAt = yield* Clock.currentTimeMillis;
        if (
          turn.retry !== undefined &&
          turn.retry.retry === undefined &&
          MUSE_MODEL_OUTPUT.has((itemEvent ?? turn.items.get(String(params.itemId)))?.kind ?? "")
        )
          yield* emitRetry(turn, "completed");
        switch (method) {
          case "item/started":
          case "item/updated":
          case "item/completed": {
            const item = itemEvent!;
            if (
              item.turnId &&
              !owns(turn, item.turnId) &&
              !(turn.compact && item.kind === "compaction")
            )
              return;
            const previous = turn.items.get(item.itemId);
            if (previous && previous.revision >= item.revision) return;
            turn.items.set(item.itemId, item);
            turn.dirty.delete(item.itemId);
            // Only new model output shows that the retried request got through. A model may
            // answer with a tool call and nothing before it.
            if (!previous && MUSE_MODEL_OUTPUT.has(item.kind)) {
              if (turn.retried !== undefined && item.turnId === turn.retried.turnId) {
                for (const draft of turn.retried.blocks) {
                  // Muse can close the cut stream as failed *after* scheduling its retry.
                  // A successful revision or continued delta still belongs in the chat.
                  const latest = turn.items.get(draft.itemId);
                  if (!latest || (latest !== draft && latest.status !== "failed")) continue;
                  const cancelled = { ...latest, text: "", status: "cancelled" };
                  turn.items.set(draft.itemId, cancelled);
                  turn.dirty.delete(draft.itemId);
                  yield* publishItem(turn, cancelled);
                }
                delete turn.retried;
              }
              yield* emitRetry(turn, "completed");
            }
            yield* publishItem(turn, item);
            if (turn.compact && item.kind === "compaction" && item.status !== "inProgress") {
              yield* finish(
                turn,
                item.status === "completed" && (!item.outcome || item.outcome === "compacted")
                  ? "completed"
                  : item.status === "cancelled"
                    ? "cancelled"
                    : "failed",
                item.failureReason ?? item.reason,
              );
            }
            break;
          }
          case "item/delta": {
            const delta = yield* decode(MuseDelta, params);
            const previous = turn.items.get(delta.itemId);
            if (!previous || previous.status !== "inProgress") return;
            const field = delta.field ?? "text";
            let item = previous;
            if (field === "text") item = { ...previous, text: (previous.text ?? "") + delta.delta };
            else if (field === "output" || field === "visibleOutput")
              item = { ...previous, visibleOutput: (previous.visibleOutput ?? "") + delta.delta };
            else if (field.startsWith("summary.")) {
              const index = Number(field.slice(8));
              if (Number.isSafeInteger(index) && index >= 0 && index < 100) {
                const summary = [...(previous.summary ?? [])];
                summary[index] = (summary[index] ?? "") + delta.delta;
                item = { ...previous, summary };
              }
            }
            if (item === previous) return;
            turn.items.set(item.itemId, item);
            if (
              field === "text" &&
              delta.delta &&
              (item.kind === "agentMessage" || item.kind === "reasoning")
            ) {
              const before = previous.text ?? "";
              const paragraph =
                delta.delta.includes("\n\n") ||
                (delta.delta.startsWith("\n") && before.endsWith("\n"));
              if (!before || (paragraph && !before.includes("\n\n"))) {
                turn.dirty.delete(item.itemId);
                yield* publishItem(turn, item);
                break;
              }
            }
            turn.dirty.add(item.itemId);
            if (!turn.flushScheduled) {
              turn.flushScheduled = true;
              yield* Effect.sleep(50).pipe(
                Effect.andThen(Queue.offer(inbox, { type: "flush", turn })),
                Effect.forkIn(scope),
              );
            }
            break;
          }
          case "turn/completed": {
            if (turn.compact) return;
            const result = yield* decode(MuseTurnCompleted, params);
            // A joined Muse turn ending does not end this run; its own turn does.
            if (result.turnId !== turn.nativeId) break;
            if (result.usage) {
              const usage = result.usage;
              const earlier = turn.roundsUsage;
              turn.providerTurn = {
                ...turn.providerTurn,
                turnTokenUsage: {
                  usageScope: "main_agent",
                  usageStatus: "complete",
                  hasSubagents: hasSubagents(turn),
                  inputTokens: turn.providerTurn.turnTokenUsage?.inputTokens ?? usage.inputTokens,
                  outputTokens: (earlier?.outputTokens ?? 0) + usage.outputTokens,
                  cachedInputTokens:
                    (earlier?.cachedInputTokens ?? 0) +
                    (usage.cacheReadTokens ?? usage.cachedTokens),
                  reasoningTokens: (earlier?.reasoningTokens ?? 0) + usage.reasoningTokens,
                  ...(usage.cacheWriteTokens === undefined &&
                  earlier?.cacheCreationTokens === undefined
                    ? {}
                    : {
                        cacheCreationTokens:
                          (earlier?.cacheCreationTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
                      }),
                },
              };
            }
            const status =
              result.terminal === "completed"
                ? "completed"
                : result.terminal === "cancelled"
                  ? turn.interruptRequested
                    ? "interrupted"
                    : "cancelled"
                  : "failed";
            const notice = museIncompleteReply(result.finishReason);
            if (status === "completed" && notice)
              yield* emitNotice(turn, `finish:${result.turnId}`, notice, yield* DateTime.now);
            if (
              status === "completed" &&
              !turn.interruptRequested &&
              (turn.steers.size > 0 || thread?.goal?.status === "active")
            )
              return yield* holdForNextTurn(turn);
            yield* finish(
              turn,
              status,
              result.error?.message ?? result.reason,
              "reusable",
              result.error,
            );
            break;
          }
          case "approval/requested":
          case "approval/updated":
          case "approval/resolved":
          case "userInput/requested":
          case "userInput/settled":
            yield* handleRequestEvent(method, params, turn);
            break;
          case "session/tokenUsage": {
            const usage = yield* decode(MuseTokenUsageEvent, params);
            const previous = turn.providerTurn.turnTokenUsage;
            const contextUsage = thread?.contextUsage;
            turn.providerTurn = {
              ...turn.providerTurn,
              ...(contextUsage
                ? {
                    tokenUsage: {
                      ...turn.providerTurn.tokenUsage,
                      usedTokens: contextUsage.usedTokens,
                      inputTokens: usage.usage.inputTokens,
                      outputTokens: usage.usage.outputTokens,
                      cachedInputTokens: usage.usage.cacheReadTokens ?? usage.usage.cachedTokens,
                      reasoningOutputTokens: usage.usage.reasoningTokens,
                      updatedAt: DateTime.formatIso(yield* DateTime.now),
                    },
                  }
                : {}),
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "partial",
                hasSubagents: hasSubagents(turn),
                inputTokens: (previous?.inputTokens ?? 0) + usage.promptTokens,
                outputTokens: (previous?.outputTokens ?? 0) + usage.usage.outputTokens,
                cachedInputTokens:
                  (previous?.cachedInputTokens ?? 0) +
                  (usage.usage.cacheReadTokens ?? usage.usage.cachedTokens),
                ...(usage.usage.cacheWriteTokens === undefined &&
                previous?.cacheCreationTokens === undefined
                  ? {}
                  : {
                      cacheCreationTokens:
                        (previous?.cacheCreationTokens ?? 0) + (usage.usage.cacheWriteTokens ?? 0),
                    }),
                reasoningTokens: (previous?.reasoningTokens ?? 0) + usage.usage.reasoningTokens,
              },
            };
            yield* emit({
              type: "provider_turn.updated",
              driver: MUSE_PROVIDER,
              providerTurn: turn.providerTurn,
            });
            break;
          }
          case "session/todoListChanged": {
            const todo = yield* decode(MuseTodoList, params);
            const steps: ReadonlyArray<OrchestrationV2PlanStep> = todo.items
              .filter((item) => item.text.trim() && item.status !== "cancelled")
              .map((item, index) => ({
                id: `${turn.firstNativeId}:todo:${index}`,
                text: item.text.trim(),
                status:
                  item.status === "completed"
                    ? "completed"
                    : item.status === "inProgress"
                      ? "running"
                      : "pending",
              }));
            const time = yield* DateTime.now;
            const base = baseItem(turn, "todo", time);
            const planId =
              turn.todoPlanId ??
              (yield* idAllocator.allocate
                .plan({
                  threadId: turn.input.threadId,
                  runId: turn.input.runId,
                  driver: MUSE_PROVIDER,
                })
                .pipe(
                  Effect.mapError((cause) =>
                    protocolError("Cannot allocate Muse todo list", cause),
                  ),
                ));
            turn.todoPlanId = planId;
            yield* emit({
              type: "plan.updated",
              driver: MUSE_PROVIDER,
              plan: {
                id: planId,
                threadId: turn.input.threadId,
                runId: turn.input.runId,
                nodeId: base.nodeId,
                kind: "todo_list",
                status: steps.every((step) => step.status === "completed") ? "completed" : "active",
                steps,
              },
            });
            yield* emit({
              type: "node.updated",
              driver: MUSE_PROVIDER,
              node: {
                id: base.nodeId,
                threadId: base.threadId,
                runId: base.runId,
                parentNodeId: turn.input.rootNodeId,
                rootNodeId: turn.input.rootNodeId,
                kind: "todo_list",
                status: "completed",
                countsForRun: false,
                providerThreadId: base.providerThreadId,
                providerTurnId: base.providerTurnId,
                nativeItemRef: null,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: base.startedAt,
                completedAt: time,
              },
            });
            yield* emit({
              type: "turn_item.updated",
              driver: MUSE_PROVIDER,
              turnItem: {
                ...base,
                nativeItemRef: null,
                type: "todo_list",
                status: "completed",
                title: null,
                completedAt: time,
                planId,
                steps,
              },
            });
            break;
          }
          case "turn/retryScheduled":
          case "turn/modelRetryScheduled": {
            const scheduled = yield* decode(MuseRetryScheduled, params);
            turn.retried = {
              turnId: scheduled.turnId,
              blocks: [...turn.items.values()].filter(
                (item) =>
                  item.turnId === scheduled.turnId &&
                  (item.status === "inProgress" || item.status === "failed") &&
                  (item.kind === "agentMessage" || item.kind === "reasoning"),
              ),
            };
            const status =
              scheduled.httpStatus === undefined ? "" : ` (HTTP ${scheduled.httpStatus})`;
            turn.retry = {
              failure: makeProviderFailure({
                class: "provider_error",
                message:
                  scheduled.reason?.trim() ||
                  (scheduled.errorKind === "transport" ? "Connection error." : undefined) ||
                  `Muse's model request failed${status}: ${scheduled.errorKind?.replaceAll("_", " ") || "no reason given"}.`,
                statusCode: scheduled.httpStatus,
                retryable: true,
              }),
              retry: {
                attempt: scheduled.nextAttempt,
                maxAttempts: scheduled.maxAttempts,
                retryDelayMs: Math.trunc(scheduled.retryDelayMs),
              },
              startedAt: turn.retry?.startedAt ?? (yield* DateTime.now),
              itemOrdinal: turn.retry?.itemOrdinal ?? turn.nextOrdinal++,
            };
            yield* emitRetry(turn, "running");
            break;
          }
        }
      });
      yield* Stream.fromQueue(inbox).pipe(
        Stream.runForEach((entry) =>
          Effect.gen(function* () {
            if (entry.type === "flush") {
              const turn = entry.turn;
              turn.flushScheduled = false;
              if (active !== turn) return;
              for (const id of turn.dirty) {
                const item = turn.items.get(id);
                if (item) yield* publishItem(turn, item);
              }
              turn.dirty.clear();
            } else if (entry.epoch === hostEpoch) {
              if (entry.type === "failure") yield* failHost(entry.cause);
              else {
                if (options.nativeEventLogger && entry.method !== "item/delta")
                  yield* options.nativeEventLogger.write(
                    { provider: "muse", method: entry.method, params: entry.params },
                    input.threadId,
                  );
                yield* handleNotification(entry.method, entry.params).pipe(
                  Effect.catch((cause) =>
                    INFORMATIONAL_NOTIFICATIONS.has(entry.method)
                      ? Effect.logWarning(`Skipped an unreadable Muse ${entry.method}`, cause)
                      : failHost(cause),
                  ),
                );
              }
            }
          }).pipe(eventPermit.withPermits(1)),
        ),
        Effect.forkIn(scope),
      );
      const launchHost = Effect.fnUntraced(function* () {
        const epoch = ++hostEpoch;
        const mcpSession = yield* mcpSessions.read(input.threadId);
        const environment = McpProviderSession.withAgentDeviceEnvironment(
          chatEnvironment,
          mcpSession,
        );
        const launch = yield* agentScope.wrap({
          command: options.settings.binaryPath || "muse",
          args: [],
          name: "muse",
          threadId: input.threadId,
          env: environment,
        });
        // Finalizers run in reverse order: reap detached work after closing the host.
        const scopeUnit = launch.unit;
        let agentWasKilled = false;
        const stopScope =
          scopeUnit === undefined
            ? Effect.void
            : yield* Effect.cached(
                Effect.suspend(() => agentScope.stop(scopeUnit, agentWasKilled)),
              );
        yield* Scope.addFinalizer(scope, stopScope);
        const processExited = yield* Deferred.make<ProcessExit>();
        // Observe raw exit before acquisition: inherited stdout can also block startup cleanup.
        yield* Deferred.await(processExited).pipe(
          Effect.flatMap((exit) => {
            agentWasKilled = exit.signal === "SIGKILL" && !closed && !broken && epoch === hostEpoch;
            return stopScope;
          }),
          Effect.forkIn(scope),
        );
        const created = yield* Effect.acquireRelease(
          createMuseSdkHostEffect(
            {
              binaryPath: launch.command,
              launchArgs: launch.args,
              cwd,
              environment,
              runtimeMode: input.runtimePolicy.runtimeMode,
              contributorMode: museContributorMode(input.modelSelection),
              onProcessExit: (exit) => {
                Deferred.doneUnsafe(processExited, Effect.succeed(exit));
              },
            },
            options.createHost,
          ).pipe(
            Effect.mapError(
              (error) =>
                new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver: MUSE_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  cause: error.cause,
                }),
            ),
          ),
          (created) =>
            Effect.gen(function* () {
              if (host === created) {
                closed = true;
                hostEpoch++;
              }
              const close = Effect.tryPromise(() => created.close());
              // SDK shutdown sends SIGKILL after 10s + 2s, but inherited pipes can
              // keep its close promise pending. Let the scope reap those holders.
              yield* (
                scopeUnit === undefined
                  ? close
                  : close.pipe(Effect.interruptible, Effect.timeoutOption("13 seconds"))
              ).pipe(Effect.ignore);
            }),
          { interruptible: true },
        ).pipe(Effect.provideService(Scope.Scope, scope));
        host = created;
        hostUnit = scopeUnit;
        created.connection.onNotification((notification) => {
          Queue.offerUnsafe(inbox, {
            type: "notification",
            method: notification.method,
            params: notification.params,
            epoch,
          });
        });
        created.connection.onProtocolError((cause) => {
          if (!isHarmlessMuseOutput(cause))
            Queue.offerUnsafe(inbox, { type: "failure", cause, epoch });
        });
        // These are presentation receipts only. The matching notifications drive the UI,
        // and decisions travel as `approval/decide` and `userInput/answer` commands.
        created.connection.onServerRequest(async (request) => {
          if (request.method === "approval/request" || request.method === "userInput/request")
            return {};
          throw new Error(`Unsupported Muse server request: ${request.method}`);
        });
        // The output of a program that died closes before its exit is known, which says more.
        yield* Effect.promise(() => created.connection.closed).pipe(
          Effect.andThen(
            Effect.promise(() => created.exited).pipe(
              Effect.timeoutOption("2 seconds"),
              Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
            ),
          ),
          Effect.tap((exit) =>
            Effect.sync(() => {
              if (Option.isNone(exit) && !closed && epoch === hostEpoch)
                Queue.offerUnsafe(inbox, {
                  type: "failure",
                  // Words of an outage would make the app retry it for hours, as one of the network.
                  cause: new Error("Muse stopped sending responses."),
                  epoch,
                });
            }),
          ),
          Effect.forkIn(scope),
        );
        const reportExit = (exit: ProcessExit) => {
          if (!closed && epoch === hostEpoch) {
            const reason = created
              .stderrTail?.()
              .findLast((line) => line.trim())
              ?.trim();
            Queue.offerUnsafe(inbox, {
              type: "failure",
              cause: new Error(
                `${exit.signal ? `Muse was killed by signal ${exit.signal}` : `Muse exited unexpectedly with code ${exit.code}`}${reason ? `: ${reason}` : "."}`,
              ),
              epoch,
            });
          }
        };
        void created.exited.then(reportExit);
        yield* Deferred.await(processExited).pipe(
          Effect.tap((exit) => Effect.sync(() => reportExit(exit))),
          Effect.forkIn(scope),
        );
      });
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          closed = true;
          hostEpoch++;
          if (active) yield* finish(active, "cancelled", "Muse session closed", "broken");
          yield* settleObservedChildren("cancelled");
          yield* Queue.shutdown(inbox);
          yield* Queue.shutdown(events);
        }).pipe(eventPermit.withPermits(1)),
      );
      yield* launchHost();

      const register = Effect.fnUntraced(function* (
        args: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
      ) {
        if (broken || closed)
          return yield* protocolError("Muse host is unavailable; reopen the session");
        if (active)
          return yield* protocolError("Cannot change Muse sessions during an active turn");
        const existing = args.existingProviderThread;
        if (
          existing &&
          (existing.driver !== MUSE_PROVIDER || existing.providerInstanceId !== options.instanceId)
        )
          return yield* protocolError("Muse thread belongs to another provider instance");
        const requestedId = existing
          ? (existing.nativeThreadRef?.nativeId ?? undefined)
          : input.initialNativeThreadId;
        if (
          thread &&
          (!requestedId || requestedId === nativeSessionId) &&
          thread.appThreadId === args.threadId
        )
          return thread;
        if (thread) return yield* protocolError("Open a new host to attach another Muse session");
        let missingNativeSession = false;
        return yield* Effect.gen(function* () {
          nativeSessionId = requestedId ?? host.connection.mintCommandId();
          const mcpSession = yield* McpProviderSession.withCommandsOnFirstUse(
            yield* mcpSessions.read(args.threadId),
            { cwd: args.runtimePolicy.cwd ?? process.cwd(), environment: chatEnvironment },
          );
          if (mcpSession && !host.initializeResult.grantedCapabilities.includes("sessionMcp"))
            return yield* protocolError(
              "Update Muse Code to a version that supports session MCP servers",
            );
          const config = mcpSession
            ? {
                mcpServers: {
                  ...Object.fromEntries(
                    (mcpSession.tools?.servers ?? []).map(({ name, transport }) => [
                      name,
                      transport.type === "stdio"
                        ? {
                            transport: "stdio",
                            mode: "optional",
                            command: transport.command,
                            args: [...transport.args],
                            env: mcpServerVariableRecord(transport.env),
                          }
                        : {
                            transport: "streamableHttp",
                            mode: "optional",
                            url: transport.url,
                            headers: mcpServerVariableRecord(transport.headers),
                          },
                    ]),
                  ),
                  // Muse defaults to "required", which fails the whole run when T3's
                  // tools cannot be reached. The agent should still work without them.
                  "t3-code": {
                    transport: "streamableHttp",
                    mode: "optional",
                    url: mcpSession.endpoint,
                    headers: { Authorization: mcpSession.authorizationHeader },
                  },
                },
              }
            : undefined;
          const startModel = yield* resolveModel(args.modelSelection);
          // Resume selects it too, since the thread may predate it or its mode changed.
          // `session/setPermissionProfile` would need Muse's experimental API.
          const permissionProfile = musePermissionProfile(args.runtimePolicy.runtimeMode);
          const result = yield* request(
            requestedId ? "session/resume" : "session/start",
            requestedId
              ? // T3 already has the transcript; skip Muse's history payload.
                { excludeItems: true, ...(config ? { config } : {}), permissionProfile }
              : {
                  workspaceRoot: cwd,
                  ...(config ? { config } : {}),
                  ...(startModel ? { modelId: startModel } : {}),
                  providerId: "meta",
                  approvalMode: museApprovalMode(args.runtimePolicy.runtimeMode),
                  permissionProfile,
                },
          ).pipe(
            Effect.catch((error) => {
              missingNativeSession =
                requestedId !== undefined &&
                error.payload instanceof MspError &&
                (error.payload.kind === "sessionNotFound" || error.payload.kind === "notFound");
              return Effect.fail(error);
            }),
            Effect.flatMap((value) => decode(MuseSessionResult, value)),
          );
          if (result.session.sessionId !== nativeSessionId)
            return yield* protocolError("Muse returned a different session identity");
          if (requestedId)
            yield* request("session/setApprovalMode", {
              mode: museApprovalMode(args.runtimePolicy.runtimeMode),
            });
          // A resumed session keeps the model it last ran with; the next turn
          // switches it when the selection differs.
          const createdAt = yield* DateTime.now;
          if (requestedId)
            promptFolder =
              existing?.nativeMetadata?.museFolder ?? result.session.workspaceRoot ?? undefined;
          if (!requestedId) {
            // A new conversation holds nothing; the record keeps a later turn from adopting it.
            instructionRecord = { sessionId: nativeSessionId };
            instructionsHeld = false;
            promptFolder = workspaceRoot;
          } else if (existing?.nativeMetadata?.museInstructions?.compacted === true)
            // The stored size predates that compaction; the next reading starts a new baseline.
            lastUsedTokens = 0;
          thread = existing
            ? {
                ...existing,
                ...goalAfterClose(existing),
                providerSessionId: input.providerSessionId,
                nativeThreadRef: nativeRef(result.session.sessionId),
                status: "idle",
                updatedAt: createdAt,
              }
            : {
                id: idAllocator.derive.providerThread({
                  driver: MUSE_PROVIDER,
                  providerInstanceId: options.instanceId,
                  nativeThreadId: nativeSessionId,
                }),
                driver: MUSE_PROVIDER,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: args.threadId,
                ownerNodeId: null,
                nativeThreadRef: nativeRef(nativeSessionId),
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              };
          thread = withNativeMetadata(thread);
          session = {
            ...session,
            model: result.session.modelId ?? (requestedId ? null : (startModel ?? null)),
          };
          yield* emit({
            type: "provider_thread.updated",
            driver: MUSE_PROVIDER,
            providerThread: thread,
          });
          return thread;
        }).pipe(
          Effect.onError((cause) =>
            missingNativeSession ? Effect.void : eventPermit.withPermits(1)(failHost(cause)),
          ),
        );
      });
      const prompt = Effect.fnUntraced(function* (
        message: ProviderAdapter.ProviderAdapterV2TurnMessage,
      ) {
        const parts: SendUserTurnOptions<unknown>["input"] = [];
        const text = providerMessageTextWithAttachmentPaths({
          text: message.text,
          attachments: message.attachments,
          resolveAttachmentPath: providerHost.resolveAttachmentPath,
        });
        if (text) parts.push({ type: "text", text });
        for (const attachment of message.attachments)
          if (isProviderNativeImageAttachment(attachment)) {
            const path = providerHost.resolveAttachmentPath(attachment);
            if (!path) return yield* protocolError("Muse image attachment is missing");
            const bytes = yield* fileSystem
              .readFile(path)
              .pipe(Effect.mapError((cause) => protocolError("Cannot read Muse image", cause)));
            parts.push({
              type: "image",
              base64Data: Buffer.from(bytes).toString("base64"),
              mediaType: attachment.mimeType,
            });
          }
        if (!parts.length) return yield* protocolError("Muse needs text or an image");
        return parts;
      });
      const validateThread = (candidate: OrchestrationV2ProviderThread) =>
        thread !== undefined &&
        candidate.driver === MUSE_PROVIDER &&
        candidate.providerInstanceId === options.instanceId &&
        candidate.appThreadId === thread.appThreadId &&
        candidate.nativeThreadRef?.nativeId === nativeSessionId;
      const selectionEffort = Effect.fnUntraced(function* (selection: ModelSelection) {
        if (selection.instanceId !== options.instanceId)
          return yield* protocolError("Model selection belongs to another Muse instance");
        const catalog = options.modelCatalog ? yield* options.modelCatalog : [];
        const model = yield* resolveModel(selection);
        const selected = getModelSelectionStringOptionValue(selection, "reasoningEffort");
        // With no saved choice, the model's own default applies. A model the catalog
        // does not list yet (its check is pending or failed) keeps the choice as is.
        const capabilities = catalog.find(
          (entry) => entry.slug === selection.model || entry.slug === model,
        )?.capabilities;
        const effort = resolveMuseReasoningEffort(capabilities, selected);
        const descriptor = capabilities?.optionDescriptors?.find(
          (option) => option.id === "reasoningEffort",
        );
        const candidates =
          effort === undefined
            ? []
            : descriptor?.type === "select"
              ? thinkingLevelCandidates(
                  effort,
                  descriptor.options.map((option) => option.id),
                )
              : [effort];
        return { selected, candidates, known: capabilities != null };
      });
      /**
       * T3's rules for its own tools (wait with monitors instead of sleeping, how to
       * delegate, how to ask) go with the tools: a session that has them and never read
       * the rules polls with `sleep` and holds its turn open. `rulesDigest` leaves out the
       * bot block, whose memory the bot itself writes in this conversation.
       */
      const instructionText = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
      ) {
        const hasT3Mcp = (yield* mcpSessions.read(turnInput.threadId)) !== undefined;
        const enabled = yield* SubagentsEnabled;
        const isSubagent = turnInput.appThread.lineage.relationshipToParent === "subagent";
        // Muse joins text parts with nothing between them.
        const wrap = (rules: string | undefined) =>
          `${
            rules === undefined
              ? ""
              : `<t3_code_orchestration_instructions>${rules.trim()}</t3_code_orchestration_instructions>\n\n`
          }${runtimeInstructions}\n\n`;
        const text = wrap(
          t3OrchestrationSystemPrompt(hasT3Mcp, turnInput.threadId, enabled, isSubagent),
        );
        const rules = wrap(
          hasT3Mcp
            ? orchestrationInstructionsFor(turnInput.threadId, enabled, isSubagent, false)
            : undefined,
        );
        return {
          text,
          digest: t3InstructionTextDigest(text),
          rulesDigest: t3InstructionTextDigest(rules),
        };
      });
      type InstructionsToSend = Effect.Success<ReturnType<typeof instructionText>> & {
        readonly sessionId: string;
        readonly compactions: number;
        readonly epoch: number;
      };
      /** Under `eventPermit`: what this prompt carries, or undefined when the session holds it. */
      const decideInstructions = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
        built: Effect.Success<ReturnType<typeof instructionText>>,
      ) {
        const sessionId = nativeSessionId!;
        if (instructionsHeld === undefined) {
          // A fresh runtime re-attached to this session: what it holds is on the thread.
          const record =
            instructionRecord ?? turnInput.providerThread.nativeMetadata?.museInstructions;
          const previous = turnInput.providerThread;
          const baseline = museInstructionsBaseline({
            record,
            sessionId,
            digest: built.digest,
            // A failed start that Muse never took does not count.
            hasEarlierTurns:
              turnInput.nativeThreadHasTurns === true &&
              (previous.nativeConversationHeadRef !== null ||
                (previous.contextUsage?.usedTokens ?? 0) > 0),
            createdAt: previous.createdAt,
          });
          instructionsHeld = baseline !== "send";
          if (baseline !== "send") deliveredRulesDigest = built.rulesDigest;
          if (baseline === "adopt")
            instructionRecord = {
              sessionId,
              digest: built.digest,
              rulesDigest: built.rulesDigest,
              deliveredAt: DateTime.formatIso(yield* DateTime.now),
            };
          // Mark the session known, so a later turn never mistakes it for one to adopt.
          else if (record?.sessionId !== sessionId) instructionRecord = { sessionId };
        }
        // Changed settings resend everything; a bot's own memory edit alone does not.
        const changed =
          deliveredRulesDigest !== undefined && deliveredRulesDigest !== built.rulesDigest;
        return instructionsHeld && !changed
          ? undefined
          : ({ ...built, sessionId, compactions, epoch: hostEpoch } satisfies InstructionsToSend);
      });
      /** After Muse took a prompt that carried the text. */
      const recordInstructionDelivery = (instructions: InstructionsToSend, turn: ActiveTurn) =>
        eventPermit.withPermits(1)(
          Effect.gen(function* () {
            // A torn-down host's late reply records nothing.
            if (instructions.epoch !== hostEpoch || broken || closed) return;
            const compacted = compactions !== instructions.compactions;
            instructionsHeld = !compacted;
            deliveredRulesDigest = instructions.rulesDigest;
            instructionRecord = {
              sessionId: instructions.sessionId,
              digest: instructions.digest,
              rulesDigest: instructions.rulesDigest,
              deliveredAt: DateTime.formatIso(yield* DateTime.now),
              ...(compacted ? { compacted: true as const } : {}),
            };
            // A live turn's run persists it in order; once the turn ended no run listens.
            yield* updateThread({}, active !== turn);
          }),
        );
      const steer = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        parts: ReadonlyArray<unknown>,
        options: {
          readonly messageId?: MessageId;
          readonly instructions?: InstructionsToSend;
        } = {},
      ) {
        const { messageId, instructions } = options;
        const commandId = host.connection.mintCommandId();
        turn.steers.set(commandId, {
          ...(messageId === undefined ? {} : { messageId }),
          rules: instructions !== undefined,
        });
        const input = [
          ...(instructions ? [{ type: "text", text: instructions.text }] : []),
          ...parts,
        ];
        const result = yield* request(
          "turn/steer",
          { expectedTurnId: turn.nativeId, input },
          true,
          commandId,
        ).pipe(
          Effect.flatMap((value) => decode(MuseTurnStartResult, value)),
          Effect.onError(() => Effect.sync(() => turn.steers.delete(commandId))),
        );
        if (!owns(turn, result.turnId))
          return yield* protocolError("Muse steering targeted a different turn");
        if (instructions) yield* recordInstructionDelivery(instructions, turn);
        yield* eventPermit.withPermits(1)(
          // Muse can have read it before it answered.
          Effect.suspend(() =>
            turn.steers.has(commandId) ? reportSteer(turn, messageId, "pending") : Effect.void,
          ),
        );
      });
      /** Takes back what a stopped run has not read, so that Muse does not go on with it. */
      const dropSteers = Effect.fnUntraced(function* (turn: ActiveTurn) {
        // A queued turn can start before the first unqueue answers. Arm all of them now
        // so a later refusal never puts an already settled command back in the set.
        for (const id of turn.steers.keys()) stoppedSteers.add(id);
        for (const [id, { messageId, rules }] of turn.steers) {
          const dropped = yield* request("turn/unqueue", { turnId: id }).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (dropped) stoppedSteers.delete(id);
          // Between turns there is no inline read left to wait for. A refused steer
          // stays in stoppedSteers to catch a late start, just as after finish().
          else if (!turn.hold) continue;
          if (turn.steers.delete(id)) {
            if (dropped && rules) markInstructionsCompacted();
            yield* reportSteer(turn, messageId, dropped ? "cancelled" : "completed", !dropped);
          }
        }
      });
      /** What a `/goal` message asks for: an answer that starts no work, or a goal call that does. */
      const goalCommand = Effect.fnUntraced(function* (
        message: ProviderAdapter.ProviderAdapterV2TurnMessage,
      ): Effect.fn.Return<
        { readonly answer: string } | GoalCall | undefined,
        ProviderAdapter.ProviderAdapterV2Error
      > {
        const goal = thread?.goal ?? null;
        const command = message.attachments.length ? null : parseGoalCommand(message.text);
        if (command?.type === "show") return { answer: describeGoal(goal) };
        // A goal call during a turn can end up in Muse's log in an order that Muse itself
        // cannot read, and then the chat never opens again. So they go to an idle Muse only.
        if (wake !== undefined)
          return command === null
            ? undefined
            : { answer: "Muse Code is still working. Send this again when it is done." };
        // A goal call names no folder: Muse works where the last prompt sent it.
        const blocked =
          museVerbatimPath(promptFolder ?? workspaceRoot) !== museVerbatimPath(workspaceRoot)
            ? "This chat works in another folder now. Send Muse Code any message first, then the goal."
            : undefined;
        const startWork = (call: GoalCall) => (blocked === undefined ? call : { answer: blocked });
        if (command === null)
          return blocked === undefined &&
            carriesOnAfterFailure(message.messageId) &&
            goalStoppedByFailure(goal)
            ? { method: "goal/resume", params: {}, text: message.text }
            : undefined;
        if (command.type === "set")
          return startWork({ method: "goal/set", params: { objective: command.objective } });
        if (goal === null) return { answer: describeGoal(goal) };
        if (command.type === "clear" || (command.type === "pause" && goal.status === "active")) {
          const clear = command.type === "clear";
          const result = yield* Effect.result(request(clear ? "goal/clear" : "goal/pause", {}));
          if (result._tag === "Failure") {
            const { payload } = result.failure;
            const reason =
              payload instanceof MspError && payload.kind === "commandRejected"
                ? (payload.data.reason ?? payload.message)
                : undefined;
            // Muse sends no goalChanged for a missing goal or a pause on an inactive goal.
            if (reason !== "missing_goal" && (clear || reason !== "invalid_goal_state"))
              return yield* result.failure;
            const next = reason === "missing_goal" ? null : { ...goal, status: "paused" as const };
            yield* eventPermit.withPermits(1)(
              Effect.suspend(() =>
                thread?.goal === goal ? updateThread({ goal: next }, true) : Effect.void,
              ),
            );
            if (!clear && next === null) return { answer: describeGoal(null) };
          }
          return {
            answer: clear ? "Goal cleared." : "Goal paused. Send /goal resume to continue.",
          };
        }
        return command.type === "pause" || goal.status === "active" || goal.status === "complete"
          ? { answer: describeGoal(goal) }
          : startWork({ method: "goal/resume", params: {} });
      });
      const start = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
        compact = false,
      ) {
        if (!validateThread(turnInput.providerThread) || broken || closed)
          return yield* protocolError("Muse thread is not attached to this host");
        if (active)
          return yield* protocolError(
            "Muse already has an active turn; queue through the orchestrator",
          );
        if (turnInput.runtimePolicy.interactionMode === "plan")
          return yield* protocolError("Muse does not support dedicated Plan mode");
        if (turnInput.runtimePolicy.runtimeMode !== input.runtimePolicy.runtimeMode)
          return yield* protocolError("Runtime policy changes require a fresh Muse host");
        // The host was launched in one mode; never send a turn's content in the other.
        if (
          museContributorMode(turnInput.modelSelection) !==
          museContributorMode(input.modelSelection)
        )
          return yield* protocolError("Contributor mode changes require a fresh Muse host");
        // A continuation run takes the turn Muse already started; it sends no prompt.
        const continuation =
          turnInput.message.createdBy === "agent" &&
          turnInput.message.creationSource === "provider";
        const adopted = continuation ? wake : undefined;
        const goal = compact || continuation ? undefined : yield* goalCommand(turnInput.message);
        const answer = goal && "answer" in goal ? goal.answer : undefined;
        const goalCall = goal && "method" in goal ? goal : undefined;
        const promptless = continuation || answer !== undefined;
        const selection = promptless ? undefined : yield* selectionEffort(turnInput.modelSelection);
        let effort: string | undefined;
        const text = goalCall ? goalCall.text : turnInput.message.text;
        const parts =
          compact || promptless || text === undefined ? [] : yield* prompt(turnInput.message);
        const targetModel = promptless ? undefined : yield* resolveModel(turnInput.modelSelection);
        if (targetModel && session.model !== targetModel) {
          yield* request("session/setModel", {
            model: { modelId: targetModel, providerId: "meta" },
          });
          session = { ...session, model: targetModel };
          standingEffort = undefined;
        }
        // `turn/start` effort covers that turn only. Turns Muse starts itself (a workflow's
        // report) use the session's standing default, so it follows the user's choice too.
        for (const candidate of selection?.candidates ?? []) {
          if (candidate !== standingEffort) {
            const accepted = yield* request("session/setReasoningEffort", {
              reasoningEffort: candidate,
            }).pipe(
              Effect.timeout(STANDING_EFFORT_TIMEOUT),
              Effect.tap(() => Effect.sync(() => (standingEffort = candidate))),
              Effect.as(true),
              Effect.catch((cause) => {
                if (
                  isProtocolError(cause) &&
                  cause.payload instanceof MspError &&
                  (cause.payload.kind === "invalidParams" ||
                    cause.payload.kind === "commandRejected")
                )
                  return Effect.succeed(false);
                // Older hosts may only support the per-turn setting.
                return Effect.logWarning(
                  "Muse did not take the standing reasoning effort",
                  cause,
                ).pipe(Effect.as(true));
              }),
            );
            if (!accepted) continue;
          }
          effort = candidate;
          break;
        }
        const notice =
          selection?.known && selection.selected !== undefined && selection.selected !== effort
            ? thinkingFallbackNotice(selection.selected, effort, "Muse")
            : undefined;
        const nativeId = adopted?.nativeId ?? host.connection.mintCommandId();
        const startedAt = yield* DateTime.now;
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: idAllocator.derive.providerTurn({
            driver: MUSE_PROVIDER,
            nativeTurnId: `${options.instanceId}:${nativeSessionId}:${nativeId}`,
          }),
          providerThreadId: turnInput.providerThread.id,
          nodeId: turnInput.rootNodeId,
          runAttemptId: turnInput.attemptId,
          nativeTurnRef:
            answer !== undefined
              ? null
              : compact
                ? { ...nativeRef(nativeId), strength: "weak" }
                : nativeRef(nativeId),
          ordinal: turnInput.providerTurnOrdinal,
          status: "running",
          // Until Muse takes the prompt it is not in the conversation; a refused start
          // stays this way even if its later updates never reach the store.
          ...(compact || promptless ? {} : { promptDropped: true as const }),
          startedAt,
          completedAt: null,
        };
        const turn: ActiveTurn = {
          input: turnInput,
          providerTurn,
          firstNativeId: nativeId,
          nativeId,
          joined: new Set(),
          steers: new Map(),
          rounds: new Set(),
          items: new Map(),
          dispatchedOutputs: new Map(),
          ordinals: new Map(),
          started: new Map(),
          dirty: new Set(),
          settledRequests: new Set(),
          done: yield* Deferred.make<void>(),
          nextOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
          flushScheduled: false,
          interruptRequested: false,
          compact,
          lastEventAt: DateTime.toEpochMillis(startedAt),
        };
        const built = compact || promptless ? undefined : yield* instructionText(turnInput);
        const recordBefore = instructionRecord;
        let instructions: InstructionsToSend | undefined;
        yield* Effect.gen(function* () {
          // Decided under the permit that orders Muse's events, so no compaction slips past.
          if (built) instructions = yield* decideInstructions(turnInput, built);
          // Marked before asking: whatever `session/compact` does, the next prompt resends.
          if (compact) markInstructionsCompacted();
          trustedReadings = true;
          thread = withNativeMetadata({
            ...turnInput.providerThread,
            // The last goal Muse reported may not be stored yet.
            ...(thread?.goal === undefined ? {} : { goal: thread.goal }),
          });
          active = turn;
          yield* emit({
            type: "provider_turn.updated",
            driver: MUSE_PROVIDER,
            threadId: turnInput.threadId,
            providerTurn,
          });
          yield* updateThread({
            status: "active",
            firstRunOrdinal: thread.firstRunOrdinal ?? turnInput.runOrdinal,
            lastRunOrdinal: turnInput.runOrdinal,
          });
          yield* updateSession("running");
          if (notice && !reportedEfforts.has(notice)) {
            yield* emitNotice(turn, "thinking-fallback", notice, startedAt);
            reportedEfforts.add(notice);
          }
          if (answer !== undefined) {
            yield* publishItem(turn, {
              itemId: "goal",
              kind: "agentMessage",
              revision: 1,
              status: "completed",
              text: answer,
            });
            return yield* finish(turn, "completed");
          }
          // A user turn takes a held Muse turn: Muse runs it first, so this run shows it
          // (and its approvals), and the continuation asked for it is no longer needed.
          const held = wake;
          wake = undefined;
          if (continuation && !held) return yield* finish(turn, "completed");
          if (held && !continuation) turn.joined.add(held.nativeId);
          for (const [method, data] of held?.events ?? [])
            yield* handleNotification(method, data).pipe(Effect.catch(failHost));
        }).pipe(eventPermit.withPermits(1));
        if (!compact)
          yield* followQuietModel(turn).pipe(
            Effect.raceFirst(Deferred.await(turn.done)),
            Effect.forkIn(scope),
          );
        if (promptless) return;
        const requireOwnTurn = Effect.fnUntraced(function* (turnId: string) {
          if (turnId === nativeId) return;
          yield* eventPermit.withPermits(1)(failHost(new Error("Muse admitted an unowned turn")));
          return yield* protocolError("Muse admitted the turn under an unexpected identity");
        });
        yield* Effect.gen(function* () {
          if (compact) {
            const result = yield* request("session/compact", {}, true, nativeId).pipe(
              Effect.flatMap((value) => decode(MuseCompactResult, value)),
            );
            if (result.status === "noop")
              yield* eventPermit.withPermits(1)(
                finish(turn, "failed", result.reason ?? "Muse has no context to compact."),
              );
            else if (result.status !== "accepted")
              return yield* protocolError(
                `Muse returned an unsupported compaction status: ${result.status}`,
              );
          } else if (goalCall) {
            const result = yield* request(goalCall.method, goalCall.params, true, nativeId).pipe(
              Effect.mapError((error) =>
                error.payload instanceof MspError && error.payload.kind === "methodNotFound"
                  ? protocolError(
                      "This version of Muse Code has no goals. Update Muse Code.",
                      error,
                    )
                  : error,
              ),
              Effect.flatMap((value) => decode(MuseTurnStartResult, value)),
            );
            yield* requireOwnTurn(result.turnId);
            yield* eventPermit.withPermits(1)(markPromptAccepted(turn));
            // A round that ended already leaves T3's rules to the next prompt.
            if (instructions || parts.length)
              yield* steer(turn, parts, instructions ? { instructions } : {}).pipe(
                Effect.ignore({ log: true }),
              );
          } else {
            const result = yield* request(
              "turn/start",
              {
                input: [
                  ...(instructions ? [{ type: "text", text: instructions.text }] : []),
                  ...parts,
                ],
                displayText: turnInput.message.text || "Image attachment",
                // A resumed session keeps the root it was created with; pin it to
                // this thread's current checkout so edits land where T3 tracks them.
                workspaceRoots: [workspaceRoot],
                ifBusy: "queue",
                ...(effort ? { reasoningEffort: effort } : {}),
              },
              true,
              nativeId,
            ).pipe(Effect.flatMap((value) => decode(MuseTurnStartResult, value)));
            yield* requireOwnTurn(result.turnId);
            promptFolder = workspaceRoot;
            yield* eventPermit.withPermits(1)(markPromptAccepted(turn));
            // Admitted: the text is in the conversation. `commands` keeps turn starts in
            // order, so no older prompt can settle after this one.
            if (instructions) yield* recordInstructionDelivery(instructions, turn);
          }
        }).pipe(
          Effect.onError((cause) => {
            const error = Cause.squash(cause);
            const detail = isProtocolError(error)
              ? error.detail
              : error instanceof Error
                ? error.message
                : "Muse could not start the turn.";
            return eventPermit.withPermits(1)(
              Effect.gen(function* () {
                yield* finish(turn, "failed", detail);
                // The run drops this turn's queued updates on a failed start; store a
                // record that changed meanwhile (a compaction) directly.
                if (instructionRecord !== recordBefore) yield* updateThread({}, true);
              }),
            );
          }),
        );
      });
      // Only messages are read back; T3 owns turn and item history.
      const snapshot = Effect.fnUntraced(function* (
        current: OrchestrationV2ProviderThread,
      ): Effect.fn.Return<
        ProviderAdapter.ProviderAdapterV2ThreadSnapshot,
        ProviderAdapter.ProviderAdapterV2Error
      > {
        const result = yield* request("session/read", { excludeItems: false }, false).pipe(
          Effect.flatMap((value) => decode(MuseSessionResult, value)),
        );
        if (result.session.sessionId !== nativeSessionId)
          return yield* protocolError("Muse snapshot belongs to a different session");
        const items = result.history?.items ?? result.history?.snapshot?.state.items ?? [];
        const now = yield* DateTime.now;
        return {
          providerThread: current,
          messages: items.flatMap((item): OrchestrationV2ConversationMessage[] =>
            item.kind === "agentMessage" || item.kind === "userMessage"
              ? [
                  {
                    id: idAllocator.derive.messageFromProviderItem({
                      driver: MUSE_PROVIDER,
                      nativeItemId: `${options.instanceId}:${current.id}:${item.turnId ?? "history"}:${item.itemId}`,
                    }),
                    threadId: current.appThreadId ?? input.threadId,
                    runId: null,
                    nodeId: null,
                    role: item.kind === "agentMessage" ? "assistant" : "user",
                    text: item.text ?? "",
                    attachments: [],
                    streaming: item.status === "inProgress",
                    createdBy: item.kind === "agentMessage" ? "agent" : "user",
                    creationSource: "provider",
                    createdAt: now,
                    updatedAt: now,
                  },
                ]
              : [],
          ),
          runtimeRequests: [...pending.values()].map((entry) => entry.request),
          providerPayload: items,
        };
      });
      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: MUSE_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession: session,
        ...(routeBinding === undefined ? {} : { routeBinding }),
        events: Stream.fromQueue(events),
        // Workflows, subagents and commands run in this session's own `muse` host.
        backgroundTasksEndWithProcess: true,
        scopeUnit: Effect.sync(() => hostUnit),
        backgroundJobs: Effect.sync(() => {
          const jobs = Array.from(observedChildren, ([id, owner]) => {
            const start = owner.started.get(id);
            return { startedAtMs: start ? DateTime.toEpochMillis(start) : null };
          });
          if (wake) jobs.push({ startedAtMs: DateTime.toEpochMillis(wake.startedAt) });
          return jobs;
        }),
        // A running workflow or a held Muse turn keeps the host: idle release must wait.
        hasPendingBackgroundWork: Effect.sync(
          () =>
            observedChildren.size > 0 ||
            wake !== undefined ||
            // Muse goes on by itself after a break.
            thread?.goal?.status === "active",
        ),
        ensureThread: (args) =>
          register(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: MUSE_PROVIDER,
                  threadId: args.threadId,
                  cause,
                }),
            ),
          ),
        resumeThread: (args) =>
          register({
            threadId: args.threadId ?? args.providerThread.appThreadId ?? input.threadId,
            modelSelection: args.modelSelection ?? input.modelSelection,
            runtimePolicy: args.runtimePolicy ?? input.runtimePolicy,
            existingProviderThread: args.providerThread,
          }).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: MUSE_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),
        startTurn: (args) =>
          start(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: MUSE_PROVIDER,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),
        compactThread: (args) => start(args, true).pipe(commands.withPermits(1)),
        steerTurn: (args) =>
          Effect.gen(function* () {
            const turn = active;
            // Between two turns of a run there is nothing to steer yet.
            if (turn?.hold) yield* Deferred.await(turn.hold);
            if (
              !turn ||
              turn !== active ||
              turn.providerTurn.id !== args.providerTurnId ||
              !validateThread(args.providerThread) ||
              turn.compact
            )
              return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
                driver: MUSE_PROVIDER,
                providerThreadId: args.providerThread.id,
              });
            const parts = yield* prompt(args.message);
            // A steer is a prompt too: after a compaction or a settings change it carries the text.
            const built = yield* instructionText(turn.input);
            const instructions = yield* eventPermit.withPermits(1)(
              decideInstructions(turn.input, built),
            );
            yield* steer(turn, parts, {
              messageId: args.message.messageId,
              ...(instructions ? { instructions } : {}),
            });
          }).pipe(
            commands.withPermits(1),
            Effect.mapError((cause) =>
              cause._tag === "ProviderAdapterSteerRunUnsupportedError"
                ? cause
                : new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver: MUSE_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
            ),
          ),
        interruptTurn: (args) =>
          Effect.gen(function* () {
            const turn = active;
            if (
              !validateThread(args.providerThread) ||
              (turn && turn.providerTurn.id !== args.providerTurnId)
            )
              return yield* protocolError("This Muse turn is no longer active");
            const directStop = args.requestRuntimeRestart === true;
            const hasBackground =
              observedChildren.size > 0 ||
              wake !== undefined ||
              Array.from(pending.values()).some((entry) => entry.request.providerTurnId === null);
            if (!turn && !directStop)
              return yield* protocolError("This Muse turn is no longer active");
            const stopHost = turn?.compact || (directStop && hasBackground);
            if (turn) {
              turn.interruptRequested = true;
              yield* dropSteers(turn);
            }
            if (turn?.hold) {
              // Nothing runs at this moment: without its goal and words Muse starts no turn,
              // unless one began just now, which is then stopped like any other.
              const { hold } = turn;
              if (thread?.goal?.status === "active")
                yield* request("goal/pause", {}).pipe(Effect.ignore);
              else yield* finishIfStillHeld(turn, hold);
              yield* Deferred.await(hold);
            }
            if (turn && turn === active && !turn.compact) {
              // Muse runs joined turns first. Notify each owner before closing the host.
              for (const joined of turn.joined)
                yield* request("turn/interrupt", { turnId: joined }).pipe(Effect.ignore);
              const interrupt = request("turn/interrupt", { turnId: turn.nativeId }).pipe(
                Effect.andThen(
                  Deferred.await(turn.done).pipe(
                    Effect.timeout(options.requestTimeoutMs ?? 30_000),
                    Effect.mapError((cause) =>
                      protocolError("Muse did not confirm interruption", cause),
                    ),
                  ),
                ),
              );
              if (stopHost) yield* interrupt.pipe(Effect.ignore);
              else
                yield* interrupt.pipe(
                  Effect.onError((cause) => eventPermit.withPermits(1)(failHost(cause))),
                );
            }
            if (!stopHost) return;
            // Compaction and workflow children run independently of the foreground turn.
            yield* eventPermit.withPermits(1)(
              Effect.gen(function* () {
                if (broken || closed) return;
                hostEpoch++;
                yield* Effect.tryPromise(() => host.close()).pipe(
                  Effect.mapError((cause) => protocolError("Cannot stop the Muse host", cause)),
                  Effect.onError(failHost),
                );
                broken = true;
                wake = undefined;
                if (active) yield* finish(active, "interrupted", undefined, "broken");
                yield* settleObservedChildren("interrupted");
                yield* updateSession("stopped");
                yield* Queue.end(events);
              }),
            );
          }).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterInterruptError({
                  driver: MUSE_PROVIDER,
                  providerThreadId: args.providerThread.id,
                  providerTurnId: args.providerTurnId,
                  cause,
                }),
            ),
          ),
        respondToRuntimeRequest: (args) =>
          Effect.gen(function* () {
            const entry = pending.get(args.requestId);
            if (!entry) return yield* protocolError("This Muse request is no longer pending");
            if (entry.native.type === "approval") yield* decideApproval(entry, args.decision);
            else {
              const questionRequest = entry.native.value;
              const parsed = [];
              for (const question of questionRequest.questions) {
                const raw = yield* decode(responseAnswerSchema, args.answers?.[question.id]);
                const values = typeof raw === "string" ? [raw] : [...new Set(raw)];
                const picked = values.filter((value) =>
                  question.options.some((option) => option.label === value),
                );
                if (question.selection.mode === "single" && picked.length > 1)
                  return yield* protocolError("Muse question selection count is invalid");
                // The card cannot show Muse's selection limits. Picks outside them go as text:
                // refusing here would leave the agent waiting on a card that is already closed.
                const fits =
                  picked.length >= (question.selection.minSelections ?? 0) &&
                  picked.length <= (question.selection.maxSelections ?? Infinity);
                const selected = fits ? picked : [];
                const text = [
                  ...(fits || !picked.length ? [] : [picked.join(", ")]),
                  ...values.filter((value) => !picked.includes(value)),
                ].join("\n");
                if (!text && !selected.length)
                  return yield* protocolError("Muse needs a nonempty answer");
                parsed.push({ question, selected, text });
              }
              const long = parsed.filter(({ text }) => text.length > MUSE_FREE_TEXT_LIMIT);
              // The whole text goes first, so it is there when the answer lets the turn go on.
              if (long.length && entry.longAnswersSent === undefined && active)
                entry.longAnswersSent = yield* steer(
                  active,
                  long.map(({ question, text }) => ({
                    type: "text",
                    text: `My full answer to "${question.question}":\n${text}`,
                  })),
                ).pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                );
              const note = entry.longAnswersSent ? LONG_ANSWER_SENT_NOTE : LONG_ANSWER_CUT_NOTE;
              const answers = parsed.map(({ question, selected, text }) => {
                const freeText =
                  text.length > MUSE_FREE_TEXT_LIMIT
                    ? `${text.slice(0, MUSE_FREE_TEXT_LIMIT - note.length).replace(/[\uD800-\uDBFF]$/u, "")}${note}`
                    : text;
                return {
                  questionId: question.id,
                  ...(selected.length
                    ? question.selection.mode === "single"
                      ? { selectedLabel: selected[0]! }
                      : { selectedLabels: selected }
                    : {}),
                  ...(freeText ? (selected.length ? { note: freeText } : { freeText }) : {}),
                };
              });
              if (args.answers) entry.response = { answers: args.answers };
              yield* request("userInput/answer", {
                userInputId: questionRequest.userInputId,
                answers,
              }).pipe(Effect.tapError(() => Effect.sync(() => delete entry.response)));
            }
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: MUSE_PROVIDER,
                  requestId: args.requestId,
                  cause,
                }),
            ),
          ),
        readThreadSnapshot: (args) =>
          (!validateThread(args.providerThread)
            ? protocolError("Snapshot requested for a different Muse thread")
            : snapshot(args.providerThread)
          ).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver: MUSE_PROVIDER,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),
        // Muse rejects forks at completed-turn boundaries (InvalidCut), so T3 uses
        // portable context handoff for forks and does not rewind Muse conversations.
        rollbackThread: (args) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver: MUSE_PROVIDER,
              providerThreadId: args.providerThread.id,
              checkpointId: args.target.checkpointId,
              cause: "Muse Code does not support conversation rollback in SSHCode.",
            }),
          ),
        forkThread: (args) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterForkThreadError({
              driver: MUSE_PROVIDER,
              providerThreadId: args.sourceProviderThread.id,
              cause: "Muse Code does not support native forks in SSHCode.",
            }),
          ),
      };
      return runtime;
    }),
  });
});
