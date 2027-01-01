import type {
  OrchestrationV2HistoricalMessage,
  SideChatActivity,
  SideChatKind,
} from "@t3tools/contracts";
import {
  ChatAttachment,
  CheckpointId,
  MessageId,
  ModelSelection,
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderSession,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderRetry,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderDriverKind,
  ProviderInstanceId,
  PositiveInt,
  ProviderUserInputAnswers,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeMode,
  RuntimeRequestId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type {
  ProviderSelectionTransitionInput,
  ProviderSelectionTransitionPlan,
} from "./selectionTransition.ts";

/** `DateTime.now` in one step instead of three, for what adapters do on every streamed update. */
export const utcNow = Effect.clockWith((clock) =>
  Effect.succeed(DateTime.makeUnsafe(clock.currentTimeMillisUnsafe())),
);

export const ProviderAdapterV2RuntimePolicy = Schema.Struct({
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  cwd: Schema.NullOr(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});
export type ProviderAdapterV2RuntimePolicy = typeof ProviderAdapterV2RuntimePolicy.Type;

export const ProviderAdapterV2TurnMessage = Schema.Struct({
  messageId: MessageId,
  text: Schema.String,
  /**
   * How much of the end of `text` asks for something now, all of it when absent. History, notes
   * and subagents' reports stand before it, and a message that only reports something has 0.
   */
  requestLength: Schema.optionalKey(Schema.Int),
  attachments: Schema.Array(ChatAttachment),
  createdBy: OrchestrationV2ConversationMessage.fields.createdBy,
  creationSource: OrchestrationV2ConversationMessage.fields.creationSource,
  scheduledTaskId: OrchestrationV2ConversationMessage.fields.scheduledTaskId,
  senderThreadId: OrchestrationV2ConversationMessage.fields.senderThreadId,
});
export type ProviderAdapterV2TurnMessage = typeof ProviderAdapterV2TurnMessage.Type;

export const ProviderAdapterV2SessionStatus = Schema.Literals([
  "starting",
  "ready",
  "running",
  "waiting",
  "stopped",
  "error",
]);
export type ProviderAdapterV2SessionStatus = typeof ProviderAdapterV2SessionStatus.Type;

export const ProviderAdapterV2Event = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("app_thread.created"),
    driver: ProviderDriverKind,
    /** A resumed child already has a saved title and model. */
    createOnly: Schema.optional(Schema.Boolean),
    appThread: OrchestrationV2AppThread,
    /** Owning run when a background agent creates a child after its root turn settles. */
    runId: Schema.optional(RunId),
  }),
  Schema.Struct({
    type: Schema.Literal("provider_session.updated"),
    driver: ProviderDriverKind,
    providerSession: OrchestrationV2ProviderSession,
  }),
  Schema.Struct({
    type: Schema.Literal("provider_thread.updated"),
    driver: ProviderDriverKind,
    providerThread: OrchestrationV2ProviderThread,
    /** Persist updates reported outside an active provider turn. */
    sessionScoped: Schema.optional(Schema.Literal(true)),
    reportedRuntimeMode: Schema.optional(
      Schema.Struct({
        previous: RuntimeMode,
        current: RuntimeMode,
      }),
    ),
    /**
     * Set when the provider rewound its own conversation outside T3, for
     * example a Pi extension moving the session-tree leaf back. Lists every
     * native turn id still on the active branch; the ingestor rolls back
     * earlier runs whose turns fell off it.
     */
    retainedNativeTurnIds: Schema.optional(Schema.Array(Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal("provider_turn.updated"),
    driver: ProviderDriverKind,
    threadId: Schema.optional(ThreadId),
    providerTurn: OrchestrationV2ProviderTurn,
    /** Questions the adapter keeps open after this turn ends; the rest of the turn's are dismissed. */
    retainedRuntimeRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  }),
  Schema.Struct({
    type: Schema.Literal("node.updated"),
    driver: ProviderDriverKind,
    node: OrchestrationV2ExecutionNode,
    /** The provider started this work after its app turn had already settled. */
    sessionScoped: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({
    type: Schema.Literal("subagent.updated"),
    driver: ProviderDriverKind,
    subagent: OrchestrationV2Subagent,
  }),
  /** A steer the provider queued stays `pending` until the agent reads it; `cancelled` if dropped unread. */
  Schema.Struct({
    type: Schema.Literal("steer.updated"),
    driver: ProviderDriverKind,
    threadId: ThreadId,
    runId: RunId,
    messageId: MessageId,
    status: Schema.Literals(["pending", "completed", "cancelled"]),
    /** A rejected offer or FIFO match clears the indicator without proving a read. */
    unconfirmed: Schema.optional(Schema.Literal(true)),
    /** Place this message just before the new reply, even if acceptance is still pending. */
    atPromptStart: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({
    type: Schema.Literal("message.updated"),
    driver: ProviderDriverKind,
    message: OrchestrationV2ConversationMessage,
  }),
  Schema.Struct({
    type: Schema.Literal("turn_item.updated"),
    driver: ProviderDriverKind,
    turnItem: OrchestrationV2TurnItem,
    sessionScoped: Schema.optional(Schema.Literal(true)),
  }),
  /** A query process exited under a live session before its work could report back. */
  Schema.Struct({
    type: Schema.Literal("background_work.lost"),
    driver: ProviderDriverKind,
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    tasks: Schema.Array(OrchestrationV2PendingBackgroundTask),
  }),
  /**
   * Raw output from a running command. Never persisted: the session manager
   * hands it to the command output hub, which only clients showing the row see.
   * The item's final output still arrives in its `turn_item.updated`.
   */
  Schema.Struct({
    type: Schema.Literal("command_output.delta"),
    driver: ProviderDriverKind,
    threadId: ThreadId,
    itemId: TurnItemId,
    chunk: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("runtime_request.updated"),
    driver: ProviderDriverKind,
    threadId: Schema.optional(ThreadId),
    runtimeRequest: OrchestrationV2RuntimeRequest,
  }),
  Schema.Struct({
    type: Schema.Literal("plan.updated"),
    driver: ProviderDriverKind,
    plan: OrchestrationV2PlanArtifact,
  }),
  Schema.Struct({
    type: Schema.Literal("turn.terminal"),
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    runOrdinal: PositiveInt,
    status: Schema.Literals(["completed", "interrupted", "cancelled"]),
    /**
     * The turn ended on a quiet spell with no prompt open, and the agent goes on by itself
     * (Antigravity after a backgrounded command): another run may follow on its own.
     */
    continuationExpected: Schema.optional(Schema.Literal(true)),
    /** The wake did no work. Withdraw only its placeholder in the chat. */
    emptyWakeMessageId: Schema.optional(MessageId),
    failure: Schema.Null,
    threadDisposition: Schema.Literals(["reusable", "broken"]),
    retainedRuntimeRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  }),
  Schema.Struct({
    type: Schema.Literal("turn.terminal"),
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    runOrdinal: PositiveInt,
    failureItemOrdinal: PositiveInt,
    status: Schema.Literal("failed"),
    /** Independent child work outlives this failed root. */
    childTurnsContinue: Schema.optional(Schema.Boolean),
    failure: OrchestrationV2ProviderFailure,
    retry: Schema.optional(OrchestrationV2ProviderRetry),
    retryStartedAt: Schema.optional(Schema.DateTimeUtc),
    threadDisposition: Schema.Literals(["reusable", "broken"]),
    retainedRuntimeRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
  }),
]);
export type ProviderAdapterV2Event = typeof ProviderAdapterV2Event.Type;

export class ProviderAdapterCapabilitiesError extends Schema.TaggedError<ProviderAdapterCapabilitiesError>()(
  "ProviderAdapterCapabilitiesError",
  {
    driver: ProviderDriverKind,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read ${this.driver} provider capabilities.`;
  }
}

export class ProviderAdapterOpenSessionError extends Schema.TaggedError<ProviderAdapterOpenSessionError>()(
  "ProviderAdapterOpenSessionError",
  {
    driver: ProviderDriverKind,
    providerSessionId: ProviderSessionId,
    requiresSignIn: Schema.optional(Schema.Literal(true)),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to open ${this.driver} provider session ${this.providerSessionId}.`;
  }
}

export class ProviderAdapterCloseSessionError extends Schema.TaggedError<ProviderAdapterCloseSessionError>()(
  "ProviderAdapterCloseSessionError",
  {
    driver: ProviderDriverKind,
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to close ${this.driver} provider session ${this.providerSessionId}.`;
  }
}

export class ProviderAdapterResumeThreadError extends Schema.TaggedError<ProviderAdapterResumeThreadError>()(
  "ProviderAdapterResumeThreadError",
  {
    driver: ProviderDriverKind,
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resume ${this.driver} provider thread ${this.providerThreadId}.`;
  }
}

export class ProviderCompactionUnsupportedError extends Schema.TaggedError<ProviderCompactionUnsupportedError>()(
  "ProviderCompactionUnsupportedError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
  },
) {
  override get message(): string {
    return "This provider does not support /compact. Start a new chat to continue with a fresh context.";
  }
}

export class ProviderAdapterEnsureThreadError extends Schema.TaggedError<ProviderAdapterEnsureThreadError>()(
  "ProviderAdapterEnsureThreadError",
  {
    driver: ProviderDriverKind,
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to ensure ${this.driver} provider thread for app thread ${this.threadId}.`;
  }
}

export class ProviderAdapterReadThreadSnapshotError extends Schema.TaggedError<ProviderAdapterReadThreadSnapshotError>()(
  "ProviderAdapterReadThreadSnapshotError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to read ${this.driver} provider thread snapshot ${this.providerThreadId}.`;
  }
}

export class ProviderAdapterRollbackThreadError extends Schema.TaggedError<ProviderAdapterRollbackThreadError>()(
  "ProviderAdapterRollbackThreadError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    checkpointId: Schema.optional(CheckpointId),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to roll back ${this.driver} provider thread ${this.providerThreadId}.`;
  }
}

export class ProviderAdapterForkThreadError extends Schema.TaggedError<ProviderAdapterForkThreadError>()(
  "ProviderAdapterForkThreadError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to fork ${this.driver} provider thread ${this.providerThreadId}.`;
  }
}

export class ProviderAdapterTurnStartError extends Schema.TaggedError<ProviderAdapterTurnStartError>()(
  "ProviderAdapterTurnStartError",
  {
    driver: ProviderDriverKind,
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    runId: RunId,
    cause: Schema.optional(Schema.Defect()),
    /** The provider declined this turn before it read the prompt and can reuse the session. */
    refusedBeforePrompt: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    return `Failed to start run ${this.runId} on ${this.driver} provider thread ${this.providerThreadId}.`;
  }
}

/** Native steering cannot accept the input; queue it as a follow-up without interrupting. */
export class ProviderAdapterSteerRunUnsupportedError extends Schema.TaggedError<ProviderAdapterSteerRunUnsupportedError>()(
  "ProviderAdapterSteerRunUnsupportedError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    /** The running turn refused this steer only; later steers may still land. */
    refused: Schema.optionalKey(Schema.Literal(true)),
  },
) {
  override get message(): string {
    return this.refused === true
      ? `${this.driver} provider thread ${this.providerThreadId} refused a steer while its turn was busy.`
      : `${this.driver} provider thread ${this.providerThreadId} does not support active-run steering.`;
  }
}

export class ProviderAdapterSteerRunError extends Schema.TaggedError<ProviderAdapterSteerRunError>()(
  "ProviderAdapterSteerRunError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to steer active run ${this.providerTurnId} on ${this.driver} provider thread ${this.providerThreadId}.`;
  }
}

export class ProviderAdapterInterruptError extends Schema.TaggedError<ProviderAdapterInterruptError>()(
  "ProviderAdapterInterruptError",
  {
    driver: ProviderDriverKind,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to interrupt ${this.driver} provider turn ${this.providerTurnId}.`;
  }
}

export class ProviderAdapterRuntimeRequestResponseError extends Schema.TaggedError<ProviderAdapterRuntimeRequestResponseError>()(
  "ProviderAdapterRuntimeRequestResponseError",
  {
    driver: ProviderDriverKind,
    requestId: RuntimeRequestId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to respond to ${this.driver} runtime request ${this.requestId}.`;
  }
}

export class ProviderAdapterEventStreamError extends Schema.TaggedError<ProviderAdapterEventStreamError>()(
  "ProviderAdapterEventStreamError",
  {
    /** A server-side stream failure is not evidence that the provider process died. */
    raisedByT3: Schema.optional(Schema.Boolean),
    driver: ProviderDriverKind,
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed while streaming ${this.driver} provider session ${this.providerSessionId} events.`;
  }
}

export class ProviderAdapterProtocolError extends Schema.TaggedError<ProviderAdapterProtocolError>()(
  "ProviderAdapterProtocolError",
  {
    driver: ProviderDriverKind,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    payload: Schema.optional(Schema.Unknown),
  },
) {
  override get message(): string {
    return `${this.driver} provider protocol error: ${this.detail}.`;
  }
}

export const ProviderAdapterV2Error = Schema.Union([
  ProviderAdapterCapabilitiesError,
  ProviderAdapterOpenSessionError,
  ProviderAdapterCloseSessionError,
  ProviderAdapterResumeThreadError,
  ProviderAdapterEnsureThreadError,
  ProviderAdapterReadThreadSnapshotError,
  ProviderAdapterRollbackThreadError,
  ProviderAdapterForkThreadError,
  ProviderAdapterTurnStartError,
  ProviderAdapterSteerRunUnsupportedError,
  ProviderAdapterSteerRunError,
  ProviderAdapterInterruptError,
  ProviderAdapterRuntimeRequestResponseError,
  ProviderAdapterEventStreamError,
  ProviderAdapterProtocolError,
]);
export type ProviderAdapterV2Error = typeof ProviderAdapterV2Error.Type;

/** Background cache maintenance is separate from work that blocks a model change. */
export interface ProviderSessionKeepWarmUsage {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly model: string;
  readonly requestFinishedAtMs?: number;
  readonly modelUsage?: ReadonlyArray<ProviderSessionKeepWarmUsage>;
}

export interface ProviderSessionKeepWarmHandle {
  readonly holdUntil: Effect.Effect<number | null>;
  readonly stop: Effect.Effect<void>;
  readonly finished: (input: {
    readonly contextTokens: number;
    readonly cacheTtlMs: number | undefined;
    readonly completedAtMs: number;
  }) => Effect.Effect<void>;
}

export interface ProviderSessionKeepWarm {
  readonly open: (input: {
    readonly id: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly idle: Effect.Effect<string | null>;
    readonly ping: (input: {
      readonly latestSendAtMs: number;
      readonly onSend: Effect.Effect<void>;
    }) => Effect.Effect<ProviderSessionKeepWarmUsage, Error>;
  }) => Effect.Effect<ProviderSessionKeepWarmHandle, never, Scope.Scope>;
}

/** A prompt a program sends itself later. It holds this in its process only. */
export interface ProviderSessionTimer {
  readonly id: string;
  /** When it goes off, in epoch milliseconds. */
  readonly at: number;
  readonly prompt: string;
  /** The cron fields of one that repeats. */
  readonly repeats?: string;
  /** The program forgets this one when it ends, also if the conversation is resumed. */
  readonly wakeup?: true;
}

/** Timers of a program's process, kept so that they still go off after the process ended. */
export interface ProviderSessionTimers {
  /** A process starts. `resumes`: it takes the conversation up again, and its timers with it. */
  readonly open: (input: {
    readonly threadId: ThreadId;
    readonly resumes: boolean;
    readonly nowMs: number;
  }) => {
    /** All timers the process has now. */
    readonly report: (timers: ReadonlyArray<ProviderSessionTimer>) => void;
    /** The agent called its wake-up off, which the process may not know of any more. */
    readonly stopWakeup: () => void;
    readonly closed: () => void;
  };
  /** Stop, or the conversation went back to before them. */
  readonly forget: (threadId: ThreadId) => void;
}

export interface ProviderAdapterV2OpenSessionInput {
  /** Read when loading a thread and before preparing a background summary. */
  readonly backgroundCompaction?: Effect.Effect<boolean>;
  readonly isSubagent?: boolean;
  readonly keepWarm?: ProviderSessionKeepWarm;
  readonly timers?: ProviderSessionTimers;
  readonly threadId: ThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
  readonly resumeFromSession?: OrchestrationV2ProviderSession;
  /** Native thread to activate while an eager adapter opens its provider process. */
  readonly initialNativeThreadId?: string;
  /** Preserves provider item identity across eager activation of a persisted thread. */
  readonly initialProviderItemIdentityVersion?: 2;
}

export interface ProviderAdapterV2EnsureThreadInput {
  readonly threadId: ThreadId;
  /** The app thread's title, for providers that name their native sessions. */
  readonly title?: string;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
  readonly providerSessionId?: ProviderSessionId;
  readonly existingProviderThread?: OrchestrationV2ProviderThread;
}

export interface ProviderAdapterV2TurnInput {
  readonly appThread: OrchestrationV2AppThread;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly runOrdinal: number;
  /** Whether the current native session has an accepted turn; omitted when unknown. */
  readonly nativeThreadHasTurns?: boolean;
  readonly providerTurnOrdinal: number;
  readonly restartContinuationOfRunId?: RunId;
  readonly attemptId: RunAttemptId;
  readonly rootNodeId: NodeId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly message: ProviderAdapterV2TurnMessage;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
  /** The highest stored turn ordinal of a provider thread in an app thread, or 0. */
  readonly readLatestProviderTurnOrdinal?: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
  }) => Effect.Effect<number>;
  /** Read only when a failed native session must be replaced mid-turn. */
  readonly recoveryHistory?: Effect.Effect<
    ReadonlyArray<OrchestrationV2HistoricalMessage>,
    unknown
  >;
  /**
   * What the thread's MCP Apps want the agent to know (`ui/update-model-context`),
   * latest per app, keyed stably per app. Adapters that host apps deliver it as
   * application context; others never receive any.
   */
  readonly appContext?: ReadonlyArray<{ readonly key: string; readonly text: string }>;
  /** Called right before the prompt can first reach the provider. See `reportsPromptOffer`. */
  readonly onPromptOffer?: () => void;
}

export interface ProviderAdapterV2SteerInput {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurnId: ProviderTurnId;
  readonly message: ProviderAdapterV2TurnMessage;
}

export interface ProviderAdapterV2InterruptInput {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurnId: ProviderTurnId;
  /** When true, the next `startTurn` may respawn the provider runtime (Grok Stop recovery). */
  readonly requestRuntimeRestart?: boolean;
  /** The Stop also cancelled the runs that waited to show what the provider did on its own. */
  readonly cancelsWakes?: boolean;
}

export interface ProviderAdapterV2RuntimeRequestResponseInput {
  readonly requestId: RuntimeRequestId;
  readonly decision?: ProviderApprovalDecision;
  readonly answers?: ProviderUserInputAnswers;
  readonly response?: unknown;
}

export interface ProviderAdapterV2ThreadSnapshot {
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  /** Ids in `messages` that hold the agent's reasoning, not its reply. */
  readonly reasoningMessageIds?: ReadonlyArray<OrchestrationV2ConversationMessage["id"]>;
  readonly assistantFramingCuts?: ReadonlyMap<
    OrchestrationV2ConversationMessage["id"],
    { readonly cutText: string; readonly notice: string }
  >;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly providerPayload?: unknown;
}

export interface ProviderAdapterV2ReadThreadSnapshotInput {
  readonly providerThread: OrchestrationV2ProviderThread;
}

export type ProviderAdapterV2RollbackTarget =
  | {
      readonly type: "thread_start";
      readonly checkpointId: CheckpointId;
      readonly appRunOrdinal: 0;
    }
  | {
      readonly type: "provider_turn";
      readonly checkpointId: CheckpointId;
      readonly appRunOrdinal: number;
      readonly providerTurn: OrchestrationV2ProviderTurn;
    };

export interface ProviderAdapterV2RollbackThreadInput {
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapterV2RuntimePolicy;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly target: ProviderAdapterV2RollbackTarget;
  readonly providerThreadTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  /**
   * `injectHistory` wrote other agents' messages into the session for a discarded turn. They lie
   * before that turn and go too: the next message brings along what still counts.
   */
  readonly dropsInjectedHistory?: boolean;
}

export interface ProviderAdapterV2ForkThreadInput {
  readonly sourceProviderThread: OrchestrationV2ProviderThread;
  readonly sourceProviderTurns?: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly providerTurnId?: ProviderTurnId;
  readonly targetThreadId: ThreadId;
  readonly ownerNodeId?: NodeId;
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapterV2RuntimePolicy;
}

/** A native compaction run on a copy of a session while the session kept working. */
export interface ProviderAdapterV2PreparedCompaction {
  /** The native session holding the compacted copy. */
  readonly nativeThreadId: string;
  /** The native session it was copied from. */
  readonly sourceNativeThreadId: string;
  /** The last completed native item of the source the copy holds; what follows it is the tail. */
  readonly cutPoint: string;
  /** The copy's context size right after compaction, before the tail. Left out only by a provider that checks the fit itself at apply. */
  readonly afterTokenCount?: number;
  /** The source's context size at the cut, when the provider can tell; the tail is counted from it. */
  readonly tokensAtCut?: number;
  /** A harness that consumes its own copy can also release it without compacting. */
  readonly isInstalled?: () => boolean;
}

export interface ProviderAdapterV2EventSubscription {
  readonly events: Stream.Stream<ProviderAdapterV2Event, ProviderAdapterV2Error>;
  readonly close: Effect.Effect<void>;
}

export interface ProviderAdapterV2HistoricalContext {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly context: string;
}

/** An MCP tool as the provider's MCP client lists it. */
export interface ProviderAdapterV2McpTool {
  readonly name: string;
  readonly _meta?: unknown;
  readonly annotations?: unknown;
}

/** MCP `CallToolResult` / `ReadResourceResult` shapes, passed through unchanged. */
export interface ProviderAdapterV2McpCallToolResult {
  readonly content: ReadonlyArray<unknown>;
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
  readonly _meta?: unknown;
}

export interface ProviderAdapterV2McpApps {
  readonly listTools: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly server: string;
  }) => Effect.Effect<ReadonlyArray<ProviderAdapterV2McpTool>, ProviderAdapterV2Error>;
  readonly callTool: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly server: string;
    readonly tool: string;
    readonly arguments: Record<string, unknown>;
  }) => Effect.Effect<ProviderAdapterV2McpCallToolResult, ProviderAdapterV2Error>;
  readonly readResource: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly server: string;
    readonly uri: string;
  }) => Effect.Effect<{ readonly contents: ReadonlyArray<unknown> }, ProviderAdapterV2Error>;
}

/** One earlier exchange in a side chat, for harnesses that take the history with each question. */
export interface ProviderAdapterV2SideQuestionExchange {
  readonly question: string;
  readonly response: string;
}

export interface ProviderAdapterV2SideQuestionAnswer {
  readonly response: string;
  /** Written by the harness, not the model: an API error or a usage-limit notice. */
  readonly synthetic?: boolean;
}

/** Streams one side-chat answer as the harness produces it. */
export type ProviderAdapterV2SideChatUpdate =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "activity"; readonly activity: SideChatActivity };

/**
 * A harness's own side conversation (Claude Code `/btw`, Codex `/side`) over
 * one thread. It never writes to the thread's transcript.
 */
export interface ProviderAdapterV2SideChat {
  readonly kind: SideChatKind;
  /** Runs one user message and resolves with the full answer text. */
  readonly ask: (input: {
    readonly prompt: string;
    readonly onUpdate: (update: ProviderAdapterV2SideChatUpdate) => Effect.Effect<void>;
  }) => Effect.Effect<string, ProviderAdapterV2Error>;
}

export interface ProviderAdapterV2SideChatInput {
  readonly threadId: ThreadId;
  /** The thread is a subagent, so the side chat gets subagent instructions. */
  readonly isSubagent?: boolean;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
  /** The thread's running session, when there is one, so the side chat can share its process. */
  readonly liveRuntime?: ProviderAdapterV2SessionRuntime;
  /**
   * The thread's provider thread and running session as they are now. A side
   * chat lives for many questions; one opened while no session ran must still
   * see the main thread's later work.
   */
  readonly current?: Effect.Effect<ProviderAdapterV2SideChatCurrent, ProviderAdapterV2Error>;
  /**
   * The thread's transcript as it stands, oldest first, read again on each run
   * so it includes the turn in flight. For harnesses that cannot branch the
   * live session and must be handed the conversation (Antigravity).
   */
  readonly transcript?: Effect.Effect<
    ReadonlyArray<OrchestrationV2HistoricalMessage>,
    ProviderAdapterV2Error
  >;
}

export interface ProviderAdapterV2SideChatCurrent {
  /** Ends this answer if a permission change would stop the main turn. */
  readonly permissionsTightened?: Effect.Effect<void, ProviderAdapterV2Error>;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapterV2RuntimePolicy;
  readonly liveRuntime?: ProviderAdapterV2SessionRuntime;
}

/** A terminal task outcome observed by the provider, not inferred from a stop timeout. */
export type ProviderAdapterV2SubagentOutcome = {
  readonly status: "completed" | "failed" | "cancelled";
  readonly completedAt: NonNullable<OrchestrationV2Subagent["completedAt"]>;
  readonly result: OrchestrationV2Subagent["result"];
};

export interface ProviderAdapterV2SessionRuntime {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly providerSessionId: ProviderSessionId;
  readonly providerSession: OrchestrationV2ProviderSession;
  /**
   * The route the process launched on, when the host named one (`ProviderHost.takeRouteBinding`).
   * Its endpoint is fixed at launch: the process keeps talking to that route.
   */
  readonly routeBinding?: string;
  readonly events: Stream.Stream<ProviderAdapterV2Event, ProviderAdapterV2Error>;
  /**
   * Manager-owned runtimes expose a synchronous subscription so concurrent
   * provider threads receive independent copies of the process event stream.
   * Adapter runtimes may omit this and expose only their single-consumer event stream.
   */
  readonly subscribeEvents?: Effect.Effect<ProviderAdapterV2EventSubscription>;
  /** A shared session can discard unrelated snapshots before they occupy a run's queue. */
  readonly subscribeFilteredEvents?: (
    accept: (event: ProviderAdapterV2Event) => boolean,
  ) => Effect.Effect<ProviderAdapterV2EventSubscription>;
  /**
   * Adapters whose native runtime can hold pending work outside an active
   * turn (for example Claude background tasks and their wake turns) report it
   * here so the session manager defers idle release while it is pending.
   */
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  /**
   * Whether the process holds hooks of a skill, which a resume does not restore. Only idle
   * release waits for them: they are not work, so a thread can still settle or detach.
   */
  readonly holdsSkillHooks?: Effect.Effect<boolean>;
  /** An idle-only hold; never consulted by model changes or root-run stop gates. */
  readonly keepWarmHoldUntil?: Effect.Effect<number | null>;
  readonly cancelKeepWarm?: Effect.Effect<void>;
  /**
   * Starts the thread's native process the way its next turn would, without sending a turn,
   * so keep-warm can ping a chat whose process a server restart ended.
   */
  readonly openIdleThread?: (input: {
    readonly appThread: OrchestrationV2AppThread;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapterV2RuntimePolicy;
  }) => Effect.Effect<void, ProviderAdapterV2Error>;
  /**
   * Per-provider-thread pending work for root-run ingestion stop gates. When
   * present, RunExecutionService uses only this probe (never the session-wide
   * hasPendingBackgroundWork) so sibling native threads cannot pin an
   * unrelated root subscription open.
   */
  readonly hasPendingBackgroundWorkForThread?: (
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<boolean>;
  /**
   * The subagents of a chat a shared program still has loaded, with the tools they started with:
   * it keeps them for a later turn to ask again, also after the chat's own thread is unloaded.
   * Absent when they end with that thread.
   */
  readonly loadedSubagents?: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2ProviderThread>, ProviderAdapterV2Error>;
  /**
   * Set when the session's background tasks and tool calls end with its process.
   * Releasing the session clears its roster and interrupts open calls.
   * Leave unset when a task can outlive the session, for example on a shared
   * server, so its thread keeps showing Waiting.
   */
  readonly backgroundTasksEndWithProcess?: true;
  /**
   * Whether a network change may now end an idle session before its timeout, or unload the idle
   * thread of a shared one. Set it only if that closes the connection to the model, the agent can
   * resume the conversation, and SSHCode sees the background work it started.
   */
  readonly releaseOnNetworkChange?: Effect.Effect<boolean>;
  /**
   * Whether a new start would run another program than this process: its file was deleted or
   * replaced, or an update or Undo points the command elsewhere. An idle session then ends before
   * the next turn. Set it only for a program that can resume a conversation.
   */
  readonly programReplaced?: Effect.Effect<boolean>;
  /** Confirm a tracked job's own process or CLI-owned schedule. Host liveness alone is insufficient. */
  readonly hasLiveBackgroundProcess?: Effect.Effect<boolean>;
  /** Idle diagnostics only. Keep job names and command text out of logs. */
  readonly backgroundJobs?: Effect.Effect<
    ReadonlyArray<{ readonly startedAtMs: number | null; readonly command?: true }>
  >;
  /**
   * Capacity for the requested model/options, independent of native thread usage.
   * `cwd` is the thread's working directory, for providers whose project config
   * can change a model's limits.
   */
  readonly getModelContextWindow?: (
    modelSelection: ModelSelection,
    cwd?: string | null,
  ) => number | undefined;
  /** Whether an option-only change preserves measured native usage and capacity.
   * Compaction thresholds are still discarded. Unknown transitions invalidate usage.
   */
  readonly canReuseContextUsage?: (previous: ModelSelection, next: ModelSelection) => boolean;
  /** "unanswered": the agent said nothing in time and may still be in the mode before. */
  readonly setRuntimeMode?: (input: {
    readonly providerThreadId: ProviderThreadId;
    readonly runtimeMode: RuntimeMode;
  }) => Effect.Effect<void | "unanswered", ProviderAdapterV2Error>;
  readonly ensureThread: (
    input: ProviderAdapterV2EnsureThreadInput,
  ) => Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapterV2Error>;
  /** A native runtime can learn that a previously loaded conversation is gone. */
  readonly canReuseLoadedThread?: (thread: OrchestrationV2ProviderThread) => boolean;
  readonly resumeThread: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly threadId?: ThreadId;
    readonly modelSelection?: ModelSelection;
    readonly runtimePolicy?: ProviderAdapterV2RuntimePolicy;
    /** The conversation took prompts before, so a missing one was lost rather than never begun. */
    readonly hasTurns?: boolean;
    /** While another program holds the session, go on in a full copy of it, under a new id. */
    readonly copyWhenHeld?: boolean;
  }) => Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapterV2Error>;
  /**
   * How a native subagent's first run since `startedAt` ended, waiting for it if it still runs.
   * Undefined if the session itself tracks the subagent, is already asked, unloads `providerThread`,
   * or gets only errors for minutes.
   */
  readonly subagentOutcome?: (input: {
    /** The loaded parent thread. */
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly subagentId: OrchestrationV2Subagent["id"];
    readonly nativeThreadId: string;
    readonly startedAt: NonNullable<OrchestrationV2Subagent["startedAt"]>;
  }) => Effect.Effect<ProviderAdapterV2SubagentOutcome | undefined, ProviderAdapterV2Error>;
  /** Lowercase slash command names advertised for this native session. */
  readonly advertisedCommandNames?: (nativeThreadId: string) => ReadonlySet<string> | undefined;
  /** False means the native protocol explicitly does not support history injection. */
  readonly injectHistory?: (
    input: ProviderAdapterV2HistoricalContext & {
      readonly providerThread: OrchestrationV2ProviderThread;
    },
  ) => Effect.Effect<boolean, ProviderAdapterV2Error>;
  readonly startTurn: (
    input: ProviderAdapterV2TurnInput,
  ) => Effect.Effect<void, ProviderAdapterV2Error>;
  /**
   * `startTurn` calls `onPromptOffer`, so a start that ended without the call sent nothing and the
   * native session is still as it was. Without this, an ended start counts as uncertain.
   */
  readonly reportsPromptOffer?: true;
  readonly compactThread?: (
    input: ProviderAdapterV2TurnInput,
  ) => Effect.Effect<void, ProviderAdapterV2Error>;
  /** A pinned head means rewind on this provider. Others advance it after every turn. */
  readonly compactionRequiresUnpinnedHead?: boolean;
  /**
   * Copies the native session at its latest completed point and runs the provider's own
   * compaction on the copy, without touching the live session or its turn. Absent when the
   * provider cannot, or compacts in the background by itself. Null means no usable cut yet;
   * retry on later usage in this turn. The prepare scope owns cleanup on failure or interruption.
   */
  readonly prepareCompaction?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<
    ProviderAdapterV2PreparedCompaction | null,
    ProviderAdapterV2Error,
    Scope.Scope
  >;
  /**
   * Called only while no turn runs on the provider thread. Adds what the source session gained
   * after the cut to the copy and returns the same provider thread on the copy, or null when the
   * source moved on (its cut is gone, or work would be lost) and the caller compacts as before.
   */
  readonly applyPreparedCompaction?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly prepared: ProviderAdapterV2PreparedCompaction;
    /** The selection the copy was prepared with. */
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<OrchestrationV2ProviderThread | null, ProviderAdapterV2Error>;
  /**
   * Where the provider compacts this native session by itself, when it knows and token usage
   * leaves `autoCompactThreshold` out. Only background compaction reads it.
   */
  readonly compactionThreshold?: (nativeThreadId: string) => Effect.Effect<number | undefined>;
  /** Best effort removal of a copy that will not be applied. */
  readonly discardPreparedCompaction?: (
    prepared: ProviderAdapterV2PreparedCompaction,
  ) => Effect.Effect<void>;
  readonly steerTurn: (
    input: ProviderAdapterV2SteerInput,
  ) => Effect.Effect<void, ProviderAdapterV2Error>;
  readonly stopTask?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly taskId: string;
  }) => Effect.Effect<void, ProviderAdapterV2Error>;
  /**
   * Moves the running tool call `toolUseId` started (a shell command or a
   * subagent) to the background, as Ctrl+B does in Claude Code: the call
   * returns at once, the work keeps running, and the turn goes on, reading any
   * waiting steer. False when that call no longer runs in the foreground.
   */
  readonly backgroundToolCall?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly toolUseId: string;
  }) => Effect.Effect<boolean, ProviderAdapterV2Error>;
  readonly interruptTurn: (
    input: ProviderAdapterV2InterruptInput,
  ) => Effect.Effect<void, ProviderAdapterV2Error>;
  /** Stops one native child through its owning runtime; the owner keeps running. */
  readonly stopSubagent?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly nativeTaskId: string;
    /** A delayed Stop must not interrupt a task resumed after this request. */
    readonly requestedAt?: NonNullable<OrchestrationV2Subagent["startedAt"]>;
  }) => Effect.Effect<void | ProviderAdapterV2SubagentOutcome, ProviderAdapterV2Error>;
  /**
   * Lets a runtime shared by several app threads unload one provider thread's
   * native state (and its MCP servers) when that app thread detaches, while
   * the runtime keeps serving the others. A later resume reloads it.
   */
  readonly unloadThread?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
  }) => Effect.Effect<void, ProviderAdapterV2Error>;
  /**
   * False when releasing this session forces a follow-up turn into a fresh
   * native session (for example, an ACP agent advertising neither `loadSession`
   * nor `sessionCapabilities.resume`). Absent means a later open resumes with
   * full native context.
   */
  readonly canResumeAfterRelease?: boolean;
  /** The scope this session's own agent process runs in now (`AgentScope.wrap`). */
  readonly scopeUnit?: Effect.Effect<string | undefined>;
  /** A shell with its own output file can keep running after this provider is killed. */
  readonly keepsShellCommands?: boolean;
  readonly respondToRuntimeRequest: (
    input: ProviderAdapterV2RuntimeRequestResponseInput,
  ) => Effect.Effect<void, ProviderAdapterV2Error>;
  /** Some drivers announce a turn before sending its prompt. On restart, can the
   * resumed conversation account for that prompt? Unknown leaves the history alone. */
  readonly hasRestartPrompt?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly turn: OrchestrationV2ProviderTurn;
    /** Cursor of the completed turn immediately before this one, when known. */
    readonly previousNativeTurnId?: string | undefined;
    readonly text: string;
  }) => Effect.Effect<boolean | undefined, ProviderAdapterV2Error>;
  readonly readThreadSnapshot: (
    input: ProviderAdapterV2ReadThreadSnapshotInput,
  ) => Effect.Effect<ProviderAdapterV2ThreadSnapshot, ProviderAdapterV2Error>;
  /**
   * Providers that accept product feedback for a thread (#7949, Codex → OpenAI)
   * expose it here; absent means the driver has no feedback channel.
   */
  readonly uploadFeedback?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly reason?: string;
  }) => Effect.Effect<{ readonly feedbackId: string }, ProviderAdapterV2Error>;
  /**
   * MCP Apps host operations through the provider's own MCP client, for
   * drivers whose protocol exposes them (Codex). Absent means apps from this
   * provider are not interactive and their tool calls stay plain tool rows.
   */
  readonly mcpApps?: ProviderAdapterV2McpApps;
  readonly rollbackThread: (
    input: ProviderAdapterV2RollbackThreadInput,
  ) => Effect.Effect<ProviderAdapterV2ThreadSnapshot, ProviderAdapterV2Error>;
  readonly forkThread: (
    input: ProviderAdapterV2ForkThreadInput,
  ) => Effect.Effect<OrchestrationV2ProviderThread, ProviderAdapterV2Error>;
  /**
   * Asks the live native process a side question (Claude Code `/btw`). None
   * when this session has no live process for the provider thread.
   */
  readonly askSideQuestion?: (input: {
    readonly providerThread: OrchestrationV2ProviderThread;
    /** A side chat uses the current policy. A handoff asks the outgoing process as it is. */
    readonly runtimePolicy?: ProviderAdapterV2RuntimePolicy;
    readonly question: string;
    readonly history: ReadonlyArray<ProviderAdapterV2SideQuestionExchange>;
    /** The provider's servers refused this question for now and the harness asks again. */
    readonly onRetry?: (retry: {
      readonly attempt: number;
      readonly maxAttempts: number;
    }) => Effect.Effect<void>;
  }) => Effect.Effect<Option.Option<ProviderAdapterV2SideQuestionAnswer>, ProviderAdapterV2Error>;
}

export class ProviderAdapterV2 extends Context.Service<
  ProviderAdapterV2,
  {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly getCapabilities: () => Effect.Effect<
      OrchestrationV2ProviderCapabilities,
      ProviderAdapterV2Error
    >;
    readonly planSelectionTransition: (
      input: ProviderSelectionTransitionInput,
    ) => Effect.Effect<ProviderSelectionTransitionPlan, ProviderAdapterV2Error>;
    /**
     * True for a harness that never reads the interaction mode. A Plan subagent's
     * brief then opens with the plan-mode text, since nothing else tells it.
     */
    readonly ignoresInteractionMode?: true;
    readonly openSession: (
      input: ProviderAdapterV2OpenSessionInput,
    ) => Effect.Effect<ProviderAdapterV2SessionRuntime, ProviderAdapterV2Error, Scope.Scope>;
    /**
     * Opens the harness's native side chat for a thread. Absent when the
     * harness has none. Everything it starts ends with the scope.
     */
    readonly openSideChat?: (
      input: ProviderAdapterV2SideChatInput,
    ) => Effect.Effect<ProviderAdapterV2SideChat, ProviderAdapterV2Error, Scope.Scope>;
  }
>()("@t3tools/provider-core/server/ProviderAdapter/ProviderAdapterV2") {}
