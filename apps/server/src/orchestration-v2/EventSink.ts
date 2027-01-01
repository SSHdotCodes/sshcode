import { queueSlot } from "./QueuedRunOrder.ts";
import {
  AGENT_MODEL_NOTICE_PREFIX,
  MOVE_NOTICE_PREFIX,
  SCHEDULE_PAUSE_NOTICE_PREFIX,
  SUBAGENTS_MOVED_NOTICE_PREFIX,
  CHAT_ONLY_WAKE_STREAK_LIMIT,
  CommandId,
  EventId,
  OrchestrationV2TurnItemJson,
  OrchestrationV2ConversationMessageJson,
  type ThreadLinkPeer,
  isTerminalRunStatus,
  isHelperThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2AppThread,
  type MessageId,
  type ThreadLink,
  type ThreadLinkCommand,
  ThreadLinkError,
  THREAD_LINKS_LIMIT,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
  type OrchestrationV2Subagent,
  OrchestrationV2StoredEvent,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  type RuntimeMode,
  RuntimeRequestId,
  type ScheduledTaskId,
  NodeId,
  type TurnItemId,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Link ids only; the sink layer has no Crypto service and adding one changes every layer that builds it.
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import {
  chatPrivacyChanged,
  registerThreadLinkAndLineageCheck,
  unregisterThreadLinkAndLineageCheck,
} from "../bots/botsRuntime.ts";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { replayAndBufferProjectedLiveEvents } from "./LiveStreamBudget.ts";
import { ResourceCleanupService } from "./ResourceCleanupService.ts";
import { encodedPayloadLength } from "../persistence/encodedEventPayload.ts";
import type { UnsequencedProjectEvent } from "../persistence/OrchestrationEventStore.ts";
import {
  boundCommandOutputForStorage,
  boundToolOutputForStorage,
  projectStoredEventForWire,
} from "./WireProjection.ts";
import {
  isStorageCauseFor,
  ProviderStorageRetry,
  retrySqliteInLine,
} from "../persistence/retrySqliteFull.ts";

import {
  activeLinkAfterOwnerInput,
  deniesLinkedThreadMutation,
  isBindingLink,
  isRemoteLink,
  linkPeerTitle,
  quietLinkTarget,
  isLinkWorkTool,
  linkById,
  linksOf,
  mergeLinkedEdits,
  ThreadLinkDeliveryBlocked,
  ThreadLinkMutationDenied,
  type ThreadLinkAwarenessReceipt,
  threadLinkEvent,
  threadLinkNotice,
  withGuard,
  withLink,
  withLinkStateOf,
  withThreadLinks,
} from "./ThreadLinks.ts";
import { remoteLinkNotice } from "./RemoteLinks.ts";
import * as ThreadLinkFiles from "./ThreadLinkFiles.ts";
import { exceededDispatchModeLimit } from "./DispatchModeLimit.ts";
import { threadSendCompletionEffects } from "./ThreadSendCompletion.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { isStreamedRowEvent, type StreamedRowEvent } from "./StreamedRows.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const isThreadLinkError = Schema.is(ThreadLinkError);

/**
 * ERRORS
 */
export class EventSinkWriteError extends Schema.TaggedError<EventSinkWriteError>()(
  "EventSinkWriteError",
  {
    eventCount: Schema.Number,
    commandId: Schema.optional(CommandId),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to write ${this.eventCount} orchestration V2 event(s).`;
  }
}

/** Refuses a command made before a turn of its chat began. Made again, it takes that turn into account. */
export class TurnBeganSinceError extends Schema.TaggedError<TurnBeganSinceError>()(
  "TurnBeganSinceError",
  {},
) {
  override get message(): string {
    return "A turn of this chat began meanwhile.";
  }
}
const isTurnBeganSince = Schema.is(TurnBeganSinceError);
export const refusedForNewTurn = (error: EventSinkV2Error): boolean =>
  error._tag === "EventSinkWriteError" && isTurnBeganSince(error.cause);

export class EventSinkStreamError extends Schema.TaggedError<EventSinkStreamError>()(
  "EventSinkStreamError",
  {
    threadId: Schema.optional(ThreadId),
    afterSequence: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.threadId === undefined
      ? "Failed to stream orchestration V2 events."
      : `Failed to stream orchestration V2 events for thread ${this.threadId}.`;
  }
}

export const EventSinkV2Error = Schema.Union([EventSinkWriteError, EventSinkStreamError]);
export type EventSinkV2Error = typeof EventSinkV2Error.Type;

/** Committed with the run, so a restart in between cannot lose the check. */
const scheduledRunEndEffects = (sql: SqlClient.SqlClient, run: OrchestrationV2Run) =>
  sql<{ readonly task_id: ScheduledTaskId | null }>`
    SELECT json_extract(payload_json, '$.scheduledTaskId') AS task_id
    FROM orchestration_v2_projection_messages WHERE message_id = ${run.userMessageId}
  `.pipe(
    Effect.map((rows): ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2> => {
      const taskId = rows[0]?.task_id ?? null;
      if (taskId === null) return [];
      const id = `scheduled-run-ended:${run.id}`;
      return [
        {
          id: `effect:${id}`,
          commandId: CommandId.make(`command:${id}`),
          threadId: run.threadId,
          request: { type: "scheduled-run.ended", runId: run.id, taskId },
        },
      ];
    }),
  );

const statusWrites = new WeakMap<OrchestrationV2ProviderThread, boolean>();

// Older rows omit these defaults. Decoding the entire row would also discard unknown
// fields, making it possible to overwrite a newer writer's changes.
const providerDefaults = Schema.decodeSync(
  OrchestrationV2ProviderThread.mapFields(
    Struct.pick(["pendingBackgroundTasks", "contextUsage", "nativeMetadata", "goal"]),
  ),
)({});

function sameProviderPayload(stored: string, expected: string) {
  const withDefaults = (json: string) => ({
    ...providerDefaults,
    ...(JSON.parse(json) as Record<string, unknown>),
  });
  try {
    return NodeUtil.isDeepStrictEqual(withDefaults(stored), withDefaults(expected));
  } catch {
    return false;
  }
}

/**
 * Tags a provider-thread payload that a writer copied to change its status. Every EventSink
 * write applies it inside its transaction: when the stored row belongs to the same native
 * session, the stored `nativeMetadata`, `contextUsage` and `goal` are kept whole. Only the adapter's
 * own updates change them. A replaced native session, or a row not stored yet, writes the
 * payload as it is. Returns the payload; pass that same object in the event.
 */
export const providerThreadStatusWrite = <Thread extends OrchestrationV2ProviderThread>(
  payload: Thread,
  options?: { readonly preserveBackgroundRoster?: boolean },
): Thread => {
  statusWrites.set(payload, options?.preserveBackgroundRoster === true);
  return payload;
};

const runFieldWrites = new WeakMap<OrchestrationV2Run, Partial<OrchestrationV2Run>>();

/**
 * Copies a run to change only these fields. The run itself belongs to its turn, which can move
 * on or end after the writer read it, so every EventSink write applies the fields to the run as
 * stored. Pass the returned object itself in the event.
 */
export const runFieldsWrite = (
  run: OrchestrationV2Run,
  fields: Pick<
    Partial<OrchestrationV2Run>,
    "delegatedCompletion" | "delegatedTaskId" | "workStartedAt"
  >,
): OrchestrationV2Run => {
  const payload = { ...run, ...fields };
  runFieldWrites.set(payload, fields);
  return payload;
};

/** `runFieldsWrite` for a run's record of subagent results. */
export const delegatedCompletionWrite = (
  run: OrchestrationV2Run,
  delegatedCompletion: NonNullable<OrchestrationV2Run["delegatedCompletion"]>,
): OrchestrationV2Run => runFieldsWrite(run, { delegatedCompletion });

const decodeQuietPeerMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const decodeLinkActivityItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);

export interface RemoteLinkChange {
  readonly thread: OrchestrationV2AppThread;
  readonly notices?: ReadonlyArray<string>;
  readonly items?: ReadonlyArray<OrchestrationV2DomainEvent>;
  /** Cancel the queued runs this link's messages started (the link ended). */
  readonly cancelQueuedOf?: CommandId;
}

/** Work a Stop calls off in the same commit. */
export interface CancelUnsettledEffects {
  readonly effectTypes: ReadonlyArray<EffectOutbox.OrchestrationEffectRequestV2["type"]>;
  readonly reason: string;
  /**
   * The attempt it ended without seeing a provider turn. A turn recorded since the command
   * read the chat is interrupted too, or it would work on after the Stop.
   */
  readonly stoppedAttemptId?: RunAttemptId;
}

/**
 * SERVICE DEFINITION
 */
export interface EventSinkV2Shape {
  /** A live provider turn can be ahead of its first database write. */
  readonly setUnrecordedTurnInterrupt: (
    attemptId: RunAttemptId,
    interrupt: Effect.Effect<void> | undefined,
  ) => Effect.Effect<void>;
  /** Whether the thread may be linked; without an id, whether any thread may be. */
  readonly mayHaveThreadLink: (threadId?: ThreadId) => Effect.Effect<boolean>;
  readonly write: (input: {
    readonly unlessMovedRunId?: RunId;
    /** Place imported history after this turn without associating it with the local run. */
    readonly appendAfterRunOrdinal?: number;
    readonly guardPendingUserInputCancellations?: boolean;
    readonly moveTurnItemToEnd?: TurnItemId;
    readonly commandId?: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    /** Read the same projection snapshot the events will update. */
    readonly prepareEvents?: Effect.Effect<ReadonlyArray<OrchestrationV2DomainEvent>, unknown>;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly writeWithEffects: (input: {
    readonly guardPendingUserInputCancellations?: boolean;
    readonly moveTurnItemToEnd?: TurnItemId;
    readonly commandId?: CommandId;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
  }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error>;
  readonly writeIfRunCurrent: (input: {
    readonly guardPendingUserInputCancellations?: boolean;
    readonly moveTurnItemToEnd?: TurnItemId;
    readonly commandId?: CommandId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly activeAttemptId: RunAttemptId;
    readonly expectedStatus: OrchestrationV2Run["status"];
    /** Commit only while the chat is still in this permission mode. */
    readonly expectedRuntimeMode?: RuntimeMode;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects?: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /**
   * Atomically commit only when the provider thread is still owned by the
   * expected run attempt and ordinal. Used for late post-terminal
   * provider_thread updates so a completed or superseded attempt cannot clobber
   * a newer attempt that already claimed the thread.
   */
  readonly writeIfProviderThreadOwner: (input: {
    readonly guardPendingUserInputCancellations?: boolean;
    readonly moveTurnItemToEnd?: TurnItemId;
    readonly commandId?: CommandId;
    readonly providerThreadId: ProviderThreadId;
    readonly runId: RunId;
    readonly activeAttemptId: RunAttemptId;
    readonly expectedLastRunOrdinal: number;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects?: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /**
   * Atomically commit only while the stored provider thread still equals
   * `expected`, the row its writer read, so a read-modify-write of the row
   * cannot overwrite an update published in between. The whole row is
   * compared because not every writer moves `updatedAt`.
   */
  readonly writeIfProviderThreadUnchanged: (input: {
    readonly expected: OrchestrationV2ProviderThread;
    /** On replacement, reject even a byte-identical report since the release snapshot. */
    readonly unchangedSince?: () =>
      | { readonly threadId: ThreadId; readonly sequence: number }
      | undefined;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the stored turn item still equals expected. */
  readonly writeIfTurnItemUnchanged: (input: {
    readonly expected: OrchestrationV2TurnItem;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Commits only if the stored subagent still equals expected. */
  readonly writeIfSubagentUnchanged: (input: {
    readonly expected: OrchestrationV2Subagent;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  }) => Effect.Effect<
    {
      readonly committed: boolean;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
    },
    EventSinkV2Error
  >;
  /** Held messages from any of the chat's links, oldest first. */
  readonly readQuietPeerMessages: (
    threadId: ThreadId,
  ) => Effect.Effect<
    ReadonlyArray<{ runId: RunId; peer: ThreadLinkPeer; text: string; senderThreadId?: ThreadId }>,
    EventSinkV2Error
  >;
  readonly acknowledgeThreadLink: (
    input: ThreadLinkAwarenessReceipt & {
      readonly messageId: MessageId;
      readonly quietRunIds?: ReadonlyArray<RunId>;
      readonly linkedEditNoteId?: string;
      readonly steer?: { readonly runId: RunId; readonly steerId: MessageId };
    },
  ) => Effect.Effect<void, EventSinkV2Error>;
  /** Takes an acknowledgement back when the agent never read that prompt: all of it goes again. */
  readonly returnThreadLink: (
    input: ThreadLinkAwarenessReceipt & {
      readonly messageId: MessageId;
      readonly quietRunIds?: ReadonlyArray<RunId>;
      readonly linkedEditNote?: OrchestrationV2AppThread["linkedEditNote"];
      readonly settleSteer?: MessageId;
    },
  ) => Effect.Effect<void, EventSinkV2Error>;
  readonly commandThreadLink: (input: ThreadLinkCommand) => Effect.Effect<void, ThreadLinkError>;
  /** The chat as stored, or undefined when it does not exist. */
  readonly readLinkThread: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2AppThread | undefined>;
  /** Every remote link and the chat holding it. */
  readonly remoteLinkThreads: Effect.Effect<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly linkId: string }>
  >;
  /**
   * One change to a chat's remote link state, read and written in one transaction. `change`
   * sees the stored chat and returns the chat to store, rows to add, and whether to cancel the
   * queued runs a link's messages started. A `key` already committed changes nothing.
   */
  readonly changeRemoteLink: (input: {
    readonly key: string;
    readonly threadId: ThreadId;
    readonly change: (
      thread: OrchestrationV2AppThread,
      now: DateTime.Utc,
    ) => Effect.Effect<RemoteLinkChange | undefined, ThreadLinkError>;
  }) => Effect.Effect<OrchestrationV2AppThread | undefined, ThreadLinkError>;
  readonly commitCommand: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly commandType: string;
    readonly acceptedAt: DateTime.Utc;
    readonly linkActor?: ThreadId;
    readonly steerGuard?: {
      readonly runId: RunId;
      readonly attemptId: RunAttemptId;
      readonly providerTurnId: ProviderTurnId;
      readonly queuedRunId: RunId;
    };
    /** Commit only if no other turn than this one runs; null when none ran. */
    readonly expectedTurnRunId?: RunId | null;
    readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
    readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
    readonly cancelUnsettledEffects?: CancelUnsettledEffects;
  }) => Effect.Effect<
    {
      readonly receipt: CommandReceiptStore.CommandReceiptV2;
      readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
      readonly committed: boolean;
      readonly cancelledEffectCount: number;
    },
    EventSinkV2Error
  >;
  readonly commitRejectedCommand: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly commandType: string;
    readonly rejectedAt: DateTime.Utc;
    readonly error: string;
  }) => Effect.Effect<CommandReceiptStore.CommandReceiptV2, EventSinkV2Error>;
  /**
   * Append a project event, fold it into its row and record the receipt in one
   * transaction. A reused command id commits nothing and returns its receipt.
   */
  readonly commitProjectCommand: (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly commandType: string;
    readonly acceptedAt: DateTime.Utc;
    readonly event: UnsequencedProjectEvent;
  }) => Effect.Effect<
    { readonly receipt: CommandReceiptStore.ProjectCommandReceiptV2; readonly committed: boolean },
    EventSinkV2Error
  >;
  /** Record a rejected project command, or return the receipt its command id already has. */
  readonly commitRejectedProjectCommand: (input: {
    readonly commandId: CommandId;
    readonly projectId: ProjectId;
    readonly commandType: string;
    readonly rejectedAt: DateTime.Utc;
    readonly error: string;
  }) => Effect.Effect<CommandReceiptStore.ProjectCommandReceiptV2, EventSinkV2Error>;
  readonly stream: (input?: {
    readonly threadId?: ThreadId;
    readonly afterSequence?: number;
    /** End replay here instead of following live events. */
    readonly throughSequence?: number;
    /** Filter before queuing live events so a busy worker retains only the events it handles. */
    readonly eventType?: OrchestrationV2DomainEvent["type"];
    /** Multi-type filter applied at publish time so workers ignore streaming deltas. */
    readonly eventTypes?: ReadonlyArray<OrchestrationV2DomainEvent["type"]>;
    /**
     * Synchronous predicate checked at publish time before queuing for this subscriber. With
     * `bounded` it can see an event twice, so there it must not depend on earlier calls.
     */
    readonly filter?: (event: OrchestrationV2DomainEvent) => boolean;
    /** Bound RPC subscribers; internal workers must not drop their subscription under load. */
    readonly bounded?: boolean;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventSinkV2Error>;
  readonly latestSequence: (input?: {
    readonly threadId?: ThreadId;
  }) => Effect.Effect<number, EventSinkV2Error>;
  readonly readByCommandId: (input: {
    readonly commandId: CommandId;
  }) => Stream.Stream<OrchestrationV2StoredEvent, EventSinkV2Error>;
  /**
   * For a server that stops: writes no longer wait for a full disk, which would hold up the
   * stop until it is ended by force. The next start recovers what could not be saved.
   */
  readonly stopWaitingForStorage: Effect.Effect<void>;
}

export class EventSinkV2 extends Context.Service<EventSinkV2, EventSinkV2Shape>()(
  "t3/orchestration-v2/EventSink/EventSinkV2",
) {}

/**
 * How many times as long as the last group took to save the next one waits, while several chats
 * write. Tests that need the same commits in every run set 0.
 */
export const GroupCommitSpacing = Context.Reference<number>(
  "t3/orchestration-v2/EventSink/GroupCommitSpacing",
  { defaultValue: () => 3 },
);

/**
 * What agents stream, stored as it comes. Some of the others need a look at what is stored first:
 * a question its answer, a notice its run, a Stop's result an account move.
 */
const STREAMED_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "assistant_message",
  "reasoning",
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
]);

/**
 * IMPLEMENTATIONS
 */
const layerBase: Layer.Layer<
  EventSinkV2,
  never,
  | CommandReceiptStore.CommandReceiptStoreV2
  | EffectOutbox.EffectOutboxV2
  | EventStore.EventStoreV2
  | ProjectionStore.ProjectionStoreV2
  | ProjectStore.ProjectStoreV2
  | SqlClient.SqlClient
  | TurnItemPositionStore.TurnItemPositionStoreV2
> = Layer.effect(
  EventSinkV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const commandReceipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const resourceCleanup = yield* ResourceCleanupService;
    const linkFiles = Option.getOrUndefined(
      yield* Effect.serviceOption(ThreadLinkFiles.ThreadLinkFiles),
    );
    // A positive is only a hint: unlink and rollback may leave an ID here. Mark
    // candidates before committing so a concurrent transaction cannot miss a link.
    // One startup scan seeds both the link hint and the lineage map for bot visibility.
    const startupRows = yield* sql<{
      thread_id: ThreadId;
      has_link: number;
      live: number;
      parent_id: string | null;
      rel: string | null;
      parent_env: string | null;
    }>`
      SELECT
        thread_id,
        (archived_at IS NULL AND deleted_at IS NULL) AS live,
        (json_type(payload_json, '$.threadLink') = 'object'
          OR json_type(payload_json, '$.threadLinks') = 'array') AS has_link,
        json_extract(payload_json, '$.lineage.parentThreadId') AS parent_id,
        json_extract(payload_json, '$.lineage.relationshipToParent') AS rel,
        json_extract(payload_json, '$.lineage.parentEnvironmentId') AS parent_env
      FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL
    `.pipe(Effect.orDie);
    const clock = yield* Clock.Clock;
    const possibleLinks = new Set<ThreadId>();
    const linkedThreadLinks = new Map<string, ReadonlyArray<ThreadLink>>();
    const syncLinkedThread = (
      threadId: string,
      thread: {
        readonly threadLink?: ThreadLink | undefined;
        readonly threadLinks?: ReadonlyArray<ThreadLink> | undefined;
      },
    ) => {
      const links = linksOf(thread);
      if (links.length > 0) linkedThreadLinks.set(threadId, links);
      else linkedThreadLinks.delete(threadId);
      chatPrivacyChanged();
    };
    const threadLineages = new Map<
      string,
      {
        readonly parentThreadId: string | null;
        readonly relationshipToParent: string | null;
        readonly parentEnvironmentId?: string | undefined;
      }
    >();
    const liveForTools = new Set<string>();
    for (const row of startupRows) {
      if (row.live) liveForTools.add(row.thread_id);
      if (row.has_link) possibleLinks.add(row.thread_id);
      if (row.parent_id !== null) {
        threadLineages.set(row.thread_id, {
          parentThreadId: row.parent_id,
          relationshipToParent: row.rel,
          ...(row.parent_env !== null ? { parentEnvironmentId: row.parent_env } : {}),
        });
      }
    }
    const linkAndLineageCheck = {
      isLive: (threadId: string) => liveForTools.has(threadId),
      isLinked: (threadId: string) => {
        const links = linkedThreadLinks.get(threadId);
        if (links === undefined || links.length === 0) return false;
        const now = clock.currentTimeMillisUnsafe();
        return links.some((link) => isBindingLink(link, now));
      },
      lineageOf: (threadId: string) => threadLineages.get(threadId),
    };
    const liveEvents = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
    let unfilteredLiveSubscribers = 0;
    const subscribeUnfilteredLive = () =>
      Effect.acquireRelease(
        PubSub.subscribe(liveEvents).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              unfilteredLiveSubscribers += 1;
            }),
          ),
        ),
        () =>
          Effect.sync(() => {
            unfilteredLiveSubscribers = Math.max(0, unfilteredLiveSubscribers - 1);
          }),
      );
    const liveEventsByType = new Map<
      OrchestrationV2DomainEvent["type"],
      PubSub.PubSub<OrchestrationV2StoredEvent>
    >();
    // Per-type queue sets so multi-type subscribers only wake when a matching event arrives.
    interface FilteredTypeSubscriber {
      readonly queue: Queue.Queue<OrchestrationV2StoredEvent>;
      /** May keep state, so it sees each event once, in order. */
      readonly filter: ((event: OrchestrationV2DomainEvent) => boolean) | undefined;
      /** What arrived while the subscriber still reads older events, not filtered yet. */
      early: Array<OrchestrationV2StoredEvent> | undefined;
      /** The last event it read from storage. */
      after: number;
      /** Its filter threw. */
      broken?: true;
    }
    const takesEvent = (sub: FilteredTypeSubscriber, stored: OrchestrationV2StoredEvent) => {
      if (sub.broken === true || stored.sequence <= sub.after) return false;
      if (sub.filter === undefined) return true;
      try {
        return sub.filter(stored.event);
      } catch (defect) {
        // Only this subscriber stops. The write and everyone else go on.
        sub.broken = true;
        Queue.failCauseUnsafe(sub.queue, Cause.die(defect));
        return false;
      }
    };
    const typeQueues = new Map<OrchestrationV2DomainEvent["type"], Set<FilteredTypeSubscriber>>();
    const subscribeEventTypes = (
      types: ReadonlyArray<OrchestrationV2DomainEvent["type"]>,
      filter?: (event: OrchestrationV2DomainEvent) => boolean,
    ) =>
      Effect.acquireRelease(
        Queue.unbounded<OrchestrationV2StoredEvent>().pipe(
          Effect.map((queue): FilteredTypeSubscriber => ({ queue, filter, early: [], after: 0 })),
          Effect.tap((sub) =>
            Effect.sync(() => {
              for (const type of types) {
                let set = typeQueues.get(type);
                if (set === undefined) {
                  set = new Set();
                  typeQueues.set(type, set);
                }
                set.add(sub);
              }
            }),
          ),
        ),
        (sub) =>
          Effect.sync(() => {
            for (const type of types) {
              const set = typeQueues.get(type);
              set?.delete(sub);
              if (set?.size === 0) typeQueues.delete(type);
            }
          }).pipe(Effect.andThen(Queue.shutdown(sub.queue))),
      );
    type ThreadChannel = {
      readonly type: OrchestrationV2DomainEvent["type"] | undefined;
      readonly types: ReadonlySet<OrchestrationV2DomainEvent["type"]> | undefined;
      readonly events: PubSub.PubSub<OrchestrationV2StoredEvent>;
    };
    const threadChannels = new Map<ThreadId, Set<ThreadChannel>>();
    const subscribeThread = (
      threadId: ThreadId,
      type: ThreadChannel["type"],
      types?: ReadonlyArray<OrchestrationV2DomainEvent["type"]>,
    ) =>
      Effect.acquireRelease(
        PubSub.unbounded<OrchestrationV2StoredEvent>().pipe(
          Effect.map((events) => {
            const channel: ThreadChannel = {
              type,
              types: types === undefined ? undefined : new Set(types),
              events,
            };
            const channels = threadChannels.get(threadId) ?? new Set<ThreadChannel>();
            channels.add(channel);
            threadChannels.set(threadId, channels);
            return channel;
          }),
        ),
        (channel) =>
          Effect.sync(() => {
            const channels = threadChannels.get(threadId);
            channels?.delete(channel);
            if (channels?.size === 0) threadChannels.delete(threadId);
          }),
      ).pipe(Effect.flatMap((channel) => PubSub.subscribe(channel.events)));
    const publishLiveEvents = (events: ReadonlyArray<OrchestrationV2StoredEvent>) =>
      Effect.gen(function* () {
        if (events.length === 0) return;
        if (unfilteredLiveSubscribers > 0) {
          yield* PubSub.publishAll(liveEvents, events);
        }
        if (liveEventsByType.size > 0) {
          let byType:
            | Map<OrchestrationV2DomainEvent["type"], Array<OrchestrationV2StoredEvent>>
            | undefined;
          for (const stored of events) {
            if (!liveEventsByType.has(stored.event.type)) continue;
            byType ??= new Map();
            let list = byType.get(stored.event.type);
            if (list === undefined) {
              list = [];
              byType.set(stored.event.type, list);
            }
            list.push(stored);
          }
          if (byType !== undefined) {
            for (const [type, matching] of byType) {
              const pubsub = liveEventsByType.get(type);
              if (pubsub !== undefined) yield* PubSub.publishAll(pubsub, matching);
            }
          }
        }
        if (typeQueues.size > 0) {
          let matchedByQueue:
            | Map<Queue.Queue<OrchestrationV2StoredEvent>, Array<OrchestrationV2StoredEvent>>
            | undefined;
          for (const stored of events) {
            const subs = typeQueues.get(stored.event.type);
            if (subs === undefined) continue;
            for (const sub of subs) {
              if (sub.early !== undefined) {
                sub.early.push(stored);
                continue;
              }
              if (!takesEvent(sub, stored)) continue;
              matchedByQueue ??= new Map();
              let list = matchedByQueue.get(sub.queue);
              if (list === undefined) {
                list = [];
                matchedByQueue.set(sub.queue, list);
              }
              list.push(stored);
            }
          }
          if (matchedByQueue !== undefined) {
            for (const [queue, matched] of matchedByQueue) {
              Queue.offerAllUnsafe(queue, matched);
            }
          }
        }
        // Preserve global publication order. Only group batches for threads with viewers.
        if (threadChannels.size === 0) return;
        let byThread: Map<ThreadId, Array<OrchestrationV2StoredEvent>> | undefined;
        for (const stored of events) {
          if (!threadChannels.has(stored.event.threadId)) continue;
          byThread ??= new Map();
          let list = byThread.get(stored.event.threadId);
          if (list === undefined) {
            list = [];
            byThread.set(stored.event.threadId, list);
          }
          list.push(stored);
        }
        if (byThread === undefined) return;
        for (const [id, batch] of byThread) {
          const channels = threadChannels.get(id);
          if (!channels) continue;
          for (const channel of channels) {
            const matching =
              channel.type === undefined && channel.types === undefined
                ? batch
                : batch.filter(
                    (stored) =>
                      (channel.type === undefined || stored.event.type === channel.type) &&
                      (channel.types === undefined || channel.types.has(stored.event.type)),
                  );
            if (matching.length) yield* PubSub.publishAll(channel.events, matching);
          }
        }
      });
    // Prepared inside the transaction; a rolled-back append never executes its observer.
    // The publication lane must not do SQL reads: the next transaction can hold SQL waiting for it.
    const commitObservers = new WeakMap<
      ReadonlyArray<OrchestrationV2StoredEvent>,
      Effect.Effect<void>
    >();
    const rememberLinkFiles = (events: ReadonlyArray<OrchestrationV2StoredEvent>) => {
      let threads: OrchestrationV2AppThread[] | undefined;
      for (const { event } of events) {
        if (event.type === "thread.created") {
          liveForTools.add(event.threadId);
          const { parentThreadId, relationshipToParent, parentEnvironmentId } =
            event.payload.lineage;
          if (parentThreadId !== null) {
            threadLineages.set(event.threadId, {
              parentThreadId,
              relationshipToParent,
              ...(parentEnvironmentId !== undefined ? { parentEnvironmentId } : {}),
            });
          }
          // `ProjectionStore` strips link state on `thread.created` (subagents spread their
          // parent thread), so a newly created thread starts unlinked until `threadLinkChanged`.
        } else if (event.type === "thread.deleted" || event.type === "thread.archived") {
          liveForTools.delete(event.threadId);
          linkedThreadLinks.delete(event.threadId);
          chatPrivacyChanged();
        } else if (event.type === "thread.unarchived") {
          liveForTools.add(event.threadId);
        } else if (event.type === "thread.metadata-updated") {
          // Adopting a subagent gives its chat a new parent.
          const { parentThreadId, relationshipToParent, parentEnvironmentId } =
            event.payload.lineage;
          const cached = threadLineages.get(event.threadId);
          if (
            cached !== undefined &&
            (cached.parentThreadId !== parentThreadId ||
              cached.parentEnvironmentId !== parentEnvironmentId)
          ) {
            if (parentThreadId === null) threadLineages.delete(event.threadId);
            else
              threadLineages.set(event.threadId, {
                parentThreadId,
                relationshipToParent,
                ...(parentEnvironmentId !== undefined ? { parentEnvironmentId } : {}),
              });
            // Links and shares reach subagents through their parents.
            chatPrivacyChanged();
          }
        }
        if ("threadLinkChanged" in event && event.threadLinkChanged === true) {
          syncLinkedThread(event.payload.id, event.payload);
          if (linkFiles !== undefined) (threads ??= []).push(event.payload);
        }
      }
      return linkFiles === undefined || threads === undefined
        ? Effect.void
        : linkFiles.remember(threads);
    };
    /** The write is saved: a subscriber's fault is not the writer's failure. */
    const announce = (publish: () => Effect.Effect<void>) =>
      Effect.catchCause(Effect.suspend(publish), (cause) =>
        Effect.logError("Could not announce a saved write", { cause }),
      );
    const publishStoredEvents = (events: ReadonlyArray<OrchestrationV2StoredEvent>) =>
      // Each stage by itself: one that breaks must not keep the news from the others.
      Effect.forEach(
        [
          () => rememberLinkFiles(events),
          () => commitObservers.get(events) ?? Effect.void,
          () => eventStore.publishCommitted(events),
          () => publishLiveEvents(events),
        ],
        announce,
        { discard: true },
      );

    // Every write waits in one line, so writes land in the order they were asked for: a
    // subagent's last text must be stored before the chat it wakes, and a finished item must not
    // be followed by an older "running" one. A write that meets a short storage problem keeps
    // its place.
    //
    // Plain streaming writes next to each other in the line share a transaction. While several
    // chats write, each group waits a few times as long as the last one took to save, so they
    // share more the busier the server is. A chat writing alone never waits. Callers hear back
    // only after COMMIT.
    const groupCommitSpacing = yield* GroupCommitSpacing;
    const GROUP_COMMIT_MAX_WAIT_MS = 25;
    const GROUP_COMMIT_MAX_WRITES = 64;
    const GROUP_COMMIT_MAX_EVENTS = 128;

    interface GroupWrite {
      readonly input: Parameters<EventSinkV2Shape["write"]>[0];
      readonly threadId: ThreadId;
    }
    interface Place {
      /** Set for a write that may share a transaction. */
      group: GroupWrite | undefined;
      /** Its turn: what a neighbour's transaction stored for it, or undefined to go ahead. */
      readonly turn: Deferred.Deferred<ReadonlyArray<OrchestrationV2StoredEvent> | undefined>;
      /** Set while a neighbour's transaction is saving it. Ends when that is settled. */
      saving: Deferred.Deferred<void> | undefined;
      /** Whether the line was busy when it came. */
      readonly waited: boolean;
      /** When its turn came, and the chat whose writes it landed when that was one chat. */
      startedAt: number;
      landed: ThreadId | undefined;
    }
    /** The writes that wait, in order. */
    const line: Array<Place> = [];
    /** The write whose turn it is. It works in its own caller's fiber. */
    let holder: Place | undefined;
    let nextGroupAt = 0;
    /** The chat whose writes landed last, when it was one chat. */
    let lastWriter: ThreadId | undefined;
    let groupTimer: ReturnType<typeof setTimeout> | undefined;
    /** When a write last found the line free, or the line last let other work in. */
    let lineBusySince = 0;
    const LINE_SLICE_MS = 8;
    /**
     * The same while something other than streamed text waits, such as a Stop. Letting other work
     * in takes a busy server 100 ms, and it would wait that long behind every group before it.
     */
    const COMMAND_SLICE_MS = 40;
    /** Until then no write keeps its place while it waits for storage. */
    let impatientUntil = 0;
    const stopping = yield* Deferred.make<void>();
    const STORAGE_IMPATIENCE_MS = 30_000;

    const insideTransaction = (context: Context.Context<never>) =>
      Option.isSome(Context.getOption(context, sql.transactionService));

    /** The writes at the head of the line that fit one transaction next to `count` others. */
    const sharersAtHead = (count: number, events: number) => {
      let sharers = 0;
      let full = false;
      for (const { group } of line) {
        full =
          group === undefined ||
          count === GROUP_COMMIT_MAX_WRITES ||
          (count > 0 && events + group.input.events.length > GROUP_COMMIT_MAX_EVENTS);
        if (full) break;
        events += group!.input.events.length;
        count += 1;
        sharers += 1;
      }
      return {
        sharers,
        full: full || count === GROUP_COMMIT_MAX_WRITES || events >= GROUP_COMMIT_MAX_EVENTS,
      };
    };

    // The line moves in single steps that no fiber can be stopped in: whoever joins or leaves
    // hands the turn on itself. So there is no moment with a free turn and nobody to take it.
    const moveLine = () => {
      if (holder !== undefined) return;
      const first = line[0];
      if (first?.group !== undefined) {
        const wait = nextGroupAt - performance.now();
        // Anything that is not a group write closes the waiting group and goes right after it.
        if (
          wait > 0 &&
          line.some(({ group }) => group?.threadId !== lastWriter) &&
          !sharersAtHead(0, 0).full
        ) {
          // @effect-diagnostics-next-line globalTimers:off -- Real time, so a test clock never stalls a write.
          groupTimer ??= setTimeout(() => {
            groupTimer = undefined;
            nextGroupAt = 0;
            moveLine();
          }, wait);
          return;
        }
      }
      clearTimeout(groupTimer);
      groupTimer = undefined;
      if (first === undefined) return;
      line.shift();
      holder = first;
      first.startedAt = performance.now();
      const go = () => {
        Deferred.doneUnsafe(first.turn, Exit.succeed(undefined));
      };
      // Not from here: that would run the next write inside the one that just ended, and a long
      // line would be one deep stack. A line that never empties lets other work in now and then.
      const commandWaits =
        first.group === undefined || line.some(({ group }) => group === undefined);
      const sliceMs = commandWaits ? COMMAND_SLICE_MS : LINE_SLICE_MS;
      if (first.startedAt - lineBusySince < sliceMs) queueMicrotask(go);
      else {
        setImmediate(() => {
          lineBusySince = performance.now();
          go();
        });
      }
    };
    const enterLine = (group: GroupWrite | undefined): Place => {
      const waited = holder !== undefined || line.length > 0;
      if (!waited) lineBusySince = performance.now();
      const place: Place = {
        group,
        waited,
        turn: Deferred.makeUnsafe(),
        saving: undefined,
        startedAt: 0,
        landed: group?.threadId,
      };
      line.push(place);
      moveLine();
      return place;
    };
    /** Ends a turn, or gives the place up. May run more than once. */
    const leaveLine = (place: Place): Effect.Effect<void> =>
      Effect.suspend(() => {
        // Its write may still land, and its caller must not go on before that is known.
        // The transaction already has the writer, so this ends.
        if (place.saving !== undefined) {
          return Effect.andThen(Deferred.await(place.saving), leaveLine(place));
        }
        if (holder === place) {
          const now = performance.now();
          const space = () => {
            if (place.group === undefined) return;
            nextGroupAt =
              now +
              Math.min(GROUP_COMMIT_MAX_WAIT_MS, (now - place.startedAt) * groupCommitSpacing);
            lastWriter = place.landed;
          };
          // Whoever waited for a write that found the line free goes right after it. Only a line
          // that stays busy gathers its writes.
          if (!place.waited) {
            holder = undefined;
            moveLine();
            space();
          } else {
            space();
            holder = undefined;
            moveLine();
          }
        } else {
          const index = line.indexOf(place);
          if (index !== -1) {
            line.splice(index, 1);
            moveLine();
          }
        }
        return Effect.void;
      });

    const awaitTurn = (place: Place) =>
      holder === place
        ? Effect.undefined
        : Effect.withSpan(Deferred.await(place.turn), "orchestrationV2.EventSink.waitForTurn");

    /** Runs `write` when its turn comes. */
    const inLine = <A, E, R>(write: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.acquireUseRelease(
        Effect.sync(() => enterLine(undefined)),
        (place) => Effect.andThen(awaitTurn(place), write),
        leaveLine,
      );

    /**
     * A transaction whose caller may give up while it waits for the writer, though not once it
     * has saved. Whoever has the writer can be the one that is stopping this caller.
     */
    const cancellableWait = <A, E, R>(
      restore: Context.Service.Shape<typeof NodeSqliteClient.WriterWait>,
      transaction: Effect.Effect<A, E, R>,
    ) =>
      sql
        .withTransaction(Effect.provideService(transaction, NodeSqliteClient.WriterWait, undefined))
        .pipe(Effect.provideService(NodeSqliteClient.WriterWait, restore));

    // Transactions commit one at a time, but each writer publishes after its
    // commit. If a writer is descheduled in between, a later commit reaches
    // subscribers first, and clients drop any event at or below the newest
    // sequence they have applied. So a writer takes this lane as the last step
    // of its transaction and holds it until it has published. Publishing never
    // waits, so a writer that holds the transaction while it waits for the
    // lane is not blocked for long.
    const publishLane = yield* Semaphore.make(1);
    const saveThenPublish = <A, E, R>(
      transaction: Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
      settled?: {
        readonly saved: (committed: A) => void;
        readonly rolledBack: (cause: Cause.Cause<unknown>) => void;
      },
    ) =>
      Effect.uninterruptibleMask((restore) => {
        let holdsLane = false;
        const takeLane = publishLane.takeIfAvailable(1).pipe(
          Effect.flatMap((acquired) =>
            acquired
              ? Effect.void
              : publishLane
                  .take(1)
                  .pipe(Effect.withSpan("orchestrationV2.EventSink.waitToPublish")),
          ),
          Effect.andThen(
            Effect.sync(() => {
              holdsLane = true;
            }),
          ),
          Effect.uninterruptible,
        );
        // Cancellation may roll back the transaction's work. Once it commits,
        // every subscriber must hear about it before this writer can exit.
        // Otherwise a failed child run can leave its parent's task running.
        return cancellableWait(
          restore,
          Effect.tap(restore(transaction), () => takeLane),
        ).pipe(
          // Effect SQL reports COMMIT failures as defects. Only failures
          // from the transaction are eligible for a retry.
          Effect.sandbox,
          Effect.tapError((cause) =>
            Effect.sync(() => {
              turnItemPositions.resetCache?.();
              settled?.rolledBack(cause);
            }),
          ),
          Effect.tap((committed) =>
            Effect.andThen(
              announce(() => publish(committed)),
              Effect.sync(() => settled?.saved(committed)),
            ),
          ),
          Effect.ensuring(Effect.suspend(() => (holdsLane ? publishLane.release(1) : Effect.void))),
        );
      });
    const commitThenPublish = <A, E, R>(
      transaction: Effect.Effect<A, E, R>,
      publish: (committed: A) => Effect.Effect<void>,
      /** Set when the caller already has its turn. */
      place?: Place,
      /** Saves this write with its neighbours. Undefined when it has none. */
      shared?: () => Effect.Effect<A, Cause.Cause<unknown>, R> | undefined,
    ): Effect.Effect<A, E | SqlError, R> =>
      Effect.withFiber((fiber) => {
        const single = saveThenPublish(transaction, publish);
        let mayShare = true;
        const attempt = Effect.suspend(() => {
          const together = mayShare ? shared?.() : undefined;
          mayShare = false;
          if (together === undefined) return single;
          // Nothing was saved when this fails. A neighbour can be the reason, so this write
          // goes alone at once, unless its caller waits for storage first.
          return Effect.catch(together, (cause) =>
            isStorageCauseFor(fiber.getRef(ProviderStorageRetry), cause)
              ? Effect.fail(cause as Cause.Cause<E | SqlError>)
              : single,
          );
        });
        if (insideTransaction(fiber.context)) {
          // Part of its caller's transaction, which holds the only writer: it must not wait for
          // others, wait for storage, or remember what the caller may still roll back. Nothing
          // in the server does this; `prepareEvents` puts more work into a write's transaction.
          return attempt.pipe(
            Effect.catch((cause) => Effect.failCause(cause)),
            Effect.ensuring(Effect.sync(() => turnItemPositions.resetCache?.())),
          );
        }
        const clock = fiber.getRef(Clock.Clock);
        return retrySqliteInLine(attempt, {
          hold: (attempts) =>
            place === undefined
              ? inLine(attempts)
              : attempts.pipe(Effect.ensuring(leaveLine(place))),
          patient: () => clock.currentTimeMillisUnsafe() >= impatientUntil,
          // Storage was away for longer than a place is kept. Whether it is a full disk or one
          // bad page, the next writes in line must not each hold up all chats as long again.
          gaveUpPlace: () => {
            impatientUntil = clock.currentTimeMillisUnsafe() + STORAGE_IMPATIENCE_MS;
          },
          again: inLine(attempt),
          stopping,
        });
      });

    /** A transaction with nothing to announce, which must still see every write before it. */
    const takeTurn = <A, E, R>(transaction: Effect.Effect<A, E, R>) =>
      Effect.withFiber<A, E | SqlError, R>((fiber) =>
        insideTransaction(fiber.context)
          ? sql.withTransaction(transaction)
          : inLine(
              Effect.uninterruptibleMask((restore) =>
                cancellableWait(restore, restore(transaction)),
              ),
            ),
      );

    // A user can answer after terminal normalization reads the pending request.
    // Recheck inside the write transaction so stale cleanup cannot erase answers.
    const guardUserInputCancellations = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      Effect.gen(function* () {
        const staleRequests = new Set<RuntimeRequestId>();
        const staleNodes = new Set<NodeId>();
        for (const event of events) {
          if (
            event.type !== "runtime-request.updated" ||
            event.payload.kind !== "user_input" ||
            event.payload.status !== "cancelled"
          )
            continue;
          const current = yield* projectionStore.getRuntimeRequest(
            event.threadId,
            event.payload.id,
          );
          if (
            current?.status !== "pending" ||
            current.kind !== "user_input" ||
            current.providerTurnId !== event.payload.providerTurnId ||
            current.responseCapability.type === "message"
          ) {
            staleRequests.add(event.payload.id);
            staleNodes.add(event.payload.nodeId);
          }
        }
        return events.filter((event) => {
          switch (event.type) {
            case "runtime-request.updated":
              return event.payload.status !== "cancelled" || !staleRequests.has(event.payload.id);
            case "node.updated":
              return event.payload.status !== "cancelled" || !staleNodes.has(event.payload.id);
            case "turn-item.updated":
              return (
                event.payload.type !== "user_input_request" ||
                event.payload.status !== "cancelled" ||
                !staleRequests.has(event.payload.requestId)
              );
            default:
              return true;
          }
        });
      });

    /**
     * The run that ended last speaks for the chat, so no run ends before one already saved. When
     * the computer's clock went back meanwhile, the run moves behind that one, as long as it was.
     */
    const endAfterEarlierRuns = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
      const { completedAt, startedAt } = run;
      if (completedAt === null) return run;
      // Archiving keeps the queue position. Its time identifies the entries to restore
      // even when the clock went back since the last turn.
      if (run.status === "cancelled" && startedAt === null && run.queuePosition != null) return run;
      const end = DateTime.formatIso(completedAt);
      const [saved] = yield* sql<{ readonly latest: string | null; readonly own: string | null }>`
        SELECT MAX(CASE WHEN run_id <> ${run.id} THEN completed_at END) AS latest,
          MAX(CASE WHEN run_id = ${run.id} THEN completed_at END) AS own
        FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_dispatch_idx
        WHERE thread_id = ${run.threadId} AND completed_at >= ${end}
      `;
      if (saved?.latest == null || saved.latest === end || saved.own === end) return run;
      const moved = DateTime.add(DateTime.makeUnsafe(saved.latest), { milliseconds: 1 });
      return {
        ...run,
        completedAt: moved,
        startedAt:
          startedAt === null || DateTime.isGreaterThan(startedAt, completedAt)
            ? startedAt
            : DateTime.subtractDuration(moved, DateTime.distance(startedAt, completedAt)),
      };
    });

    /** Applies `runFieldsWrite` payloads to the run as this write finds it. */
    const keepRunProgress = (events: ReadonlyArray<OrchestrationV2DomainEvent>) => {
      const earlier = new Map<RunId, OrchestrationV2Run>();
      return Effect.forEach(
        events,
        (event) =>
          Effect.gen(function* () {
            if (event.type !== "run.created" && event.type !== "run.updated") return event;
            let payload = event.payload;
            const fields = runFieldWrites.get(payload);
            if (fields !== undefined) {
              let current = earlier.get(payload.id);
              if (current === undefined) {
                const rows = yield* sql<{ readonly payload_json: string }>`
                  SELECT payload_json FROM orchestration_v2_projection_runs
                  WHERE run_id = ${payload.id}
                `;
                if (rows[0] !== undefined)
                  current = yield* ProjectionStore.decodeRunPayload(rows[0].payload_json);
              }
              if (current !== undefined) {
                const { workStartedAt, ...others } = fields;
                payload = {
                  ...current,
                  ...others,
                  // A turn that ended meanwhile started no new work.
                  ...(workStartedAt === undefined || current.status !== "running"
                    ? {}
                    : { workStartedAt }),
                };
              }
            }
            if (event.type === "run.updated") payload = yield* endAfterEarlierRuns(payload);
            earlier.set(payload.id, payload);
            return payload === event.payload ? event : { ...event, payload };
          }),
        { concurrency: 1 },
      );
    };

    /** Reconciles status writes and late session usage with the stored native session. */
    const keepStoredNativeState = (events: ReadonlyArray<OrchestrationV2DomainEvent>) => {
      // One read per row: nothing in this write is stored until its events are normalized.
      const storedRows = new Map<string, OrchestrationV2ProviderThread | undefined>();
      const readStored = Effect.fnUntraced(function* (id: ProviderThreadId) {
        if (storedRows.has(id)) return storedRows.get(id);
        const rows = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id = ${id}
          LIMIT 1
        `;
        const stored =
          rows[0] === undefined
            ? undefined
            : yield* ProjectionStore.decodeProviderThreadPayload(rows[0].payload_json);
        storedRows.set(id, stored);
        return stored;
      });
      const rosters =
        events.length > 1 ? new Map<ProviderThreadId, OrchestrationV2ProviderThread>() : undefined;
      return Effect.forEach(
        events,
        (input) =>
          Effect.gen(function* () {
            if (input.type !== "provider-thread.updated") return input;
            const preserveBackgroundRoster = statusWrites.get(input.payload);
            const tasks = input.payload.pendingBackgroundTasks;
            const needsOwner = tasks?.some((task) => task.runId === undefined);
            const previous = rosters?.get(input.payload.id);
            let event = input;
            if (preserveBackgroundRoster === undefined && input.runId == null && !needsOwner) {
              rosters?.set(input.payload.id, input.payload);
              return input;
            }
            const stored = yield* readStored(input.payload.id);
            // Adapters resend whole rosters. Keep the first run across later turns
            // and session-only updates, including earlier events in this write.
            const prior = previous ?? stored;
            if (tasks && needsOwner) {
              const sameSession =
                prior?.providerSessionId === input.payload.providerSessionId &&
                prior?.nativeThreadRef?.nativeId === input.payload.nativeThreadRef?.nativeId;
              const known = new Map(
                (sameSession ? prior?.pendingBackgroundTasks : undefined)?.map((task) => [
                  task.taskId,
                  task.runId,
                ]),
              );
              const pendingBackgroundTasks = tasks.map((task) => {
                const runId = known.has(task.taskId) ? known.get(task.taskId) : input.runId;
                return task.runId !== undefined || runId == null ? task : { ...task, runId };
              });
              event = { ...input, payload: { ...input.payload, pendingBackgroundTasks } };
            }
            rosters?.set(input.payload.id, event.payload);
            if (stored === undefined) return event;
            const sessionOf = (thread: OrchestrationV2ProviderThread) =>
              thread.nativeThreadRef === null
                ? null
                : `${thread.nativeThreadRef.driver}:${thread.nativeThreadRef.nativeId}`;
            if (sessionOf(stored) !== sessionOf(event.payload)) return event;
            if (preserveBackgroundRoster === undefined) {
              // The session pump can publish usage before the run drains its
              // older snapshots. Keep the report's time through every one.
              if (
                stored.providerSessionId !== event.payload.providerSessionId ||
                !DateTime.isGreaterThan(stored.updatedAt, event.payload.updatedAt)
              )
                return event;
              return {
                ...event,
                payload: {
                  ...event.payload,
                  contextUsage: stored.contextUsage ?? null,
                  updatedAt: stored.updatedAt,
                },
              };
            }
            // Whole values, never merged: the adapter may have removed a key on purpose.
            const {
              nativeMetadata: _metadata,
              contextUsage: _usage,
              pendingBackgroundTasks: _tasks,
              waitingOnBackgroundWork: _waiting,
              backgroundWaitStartedAt: _waitStartedAt,
              ...payload
            } = event.payload;
            const background =
              preserveBackgroundRoster && stored.providerSessionId === payload.providerSessionId
                ? stored
                : event.payload;
            rosters?.set(payload.id, background);
            return {
              ...event,
              payload: {
                ...payload,
                goal: stored.goal ?? null,
                ...(background.pendingBackgroundTasks === undefined
                  ? {}
                  : { pendingBackgroundTasks: background.pendingBackgroundTasks }),
                ...(background.waitingOnBackgroundWork === undefined
                  ? {}
                  : { waitingOnBackgroundWork: background.waitingOnBackgroundWork }),
                ...(background.backgroundWaitStartedAt === undefined
                  ? {}
                  : { backgroundWaitStartedAt: background.backgroundWaitStartedAt }),
                ...(stored.nativeMetadata === undefined
                  ? {}
                  : { nativeMetadata: stored.nativeMetadata }),
                ...(stored.contextUsage === undefined ? {} : { contextUsage: stored.contextUsage }),
              },
            };
          }),
        { concurrency: 1 },
      );
    };

    // A live provider can close the question using its original unanswered copy.
    // Merge the response in the write transaction, before storage and publication.
    const keepRecordedAnswer = Effect.fnUntraced(function* (
      event: OrchestrationV2DomainEvent,
    ): Effect.fn.Return<OrchestrationV2DomainEvent, unknown> {
      if (
        event.type === "runtime-request.updated" &&
        event.payload.kind === "user_input" &&
        event.payload.status === "resolved" &&
        event.payload.responseCapability.type === "live" &&
        event.payload.answers === undefined
      ) {
        const current = yield* projectionStore.getRuntimeRequest(event.threadId, event.payload.id);
        if (
          current?.answers !== undefined &&
          current.nodeId === event.payload.nodeId &&
          current.providerTurnId === event.payload.providerTurnId
        ) {
          return { ...event, payload: { ...event.payload, answers: current.answers } };
        }
      }
      if (
        event.type === "turn-item.updated" &&
        event.payload.type === "user_input_request" &&
        event.payload.status === "completed" &&
        event.payload.questionAnswer === undefined
      ) {
        const current = yield* projectionStore.getTurnItem({
          threadId: event.threadId,
          itemId: event.payload.id,
        });
        if (
          current?.type === "user_input_request" &&
          current.questionAnswer?.requestId === event.payload.requestId
        ) {
          return {
            ...event,
            payload: { ...event.payload, questionAnswer: current.questionAnswer },
          };
        }
      }
      return event;
    });

    const normalizeEvents = Effect.fnUntraced(function* (
      input: ReadonlyArray<OrchestrationV2DomainEvent>,
      {
        effects = [],
        admittingMessage = false,
        moveTurnItemToEnd,
        appendAfterRunOrdinal,
      }: {
        readonly effects?: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
        readonly admittingMessage?: boolean;
        readonly moveTurnItemToEnd?: TurnItemId;
        readonly appendAfterRunOrdinal?: number;
      } = {},
    ) {
      const visible = input.some(
        (event) =>
          event.type === "turn-item.updated" && event.payload.type === "run_interrupt_result",
      )
        ? yield* Effect.filter(input, (event) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "run_interrupt_result" &&
            event.payload.runId !== null
              ? EffectOutbox.movedRun(effectOutbox, event.payload.runId).pipe(
                  Effect.map((move) => move?.quiet !== true),
                )
              : Effect.succeed(true),
          )
        : input;
      const activity = yield* linkEventsForActivity(
        yield* keepStoredNativeState(yield* keepRunProgress(visible)),
      );
      const events = yield* linkEventsForDelivery(activity, effects, admittingMessage);
      const runOrdinals = new Map(
        events.flatMap((event) =>
          event.type === "run.created" || event.type === "run.updated"
            ? [[event.payload.id, event.payload.ordinal] as const]
            : [],
        ),
      );
      for (const [runId, ordinal] of runOrdinals) turnItemPositions.noteRun?.(runId, ordinal);
      return yield* Effect.forEach(
        events,
        (event): Effect.Effect<OrchestrationV2DomainEvent, unknown> => {
          if (event.type === "runtime-request.updated") {
            // A new thread can arrive with already resolved questions. There is
            // no earlier projection to merge until this batch commits.
            if (
              event.payload.status === "resolved" &&
              events.some(
                (other) => other.type === "thread.created" && other.threadId === event.threadId,
              )
            )
              return Effect.succeed(event);
            return keepRecordedAnswer(event);
          }
          if (event.type !== "turn-item.updated") return Effect.succeed(event);
          const item = boundToolOutputForStorage(boundCommandOutputForStorage(event.payload));
          const position =
            item.type === "system_notice" &&
            (item.id.startsWith("link:") ||
              item.id.startsWith(AGENT_MODEL_NOTICE_PREFIX) ||
              item.id.startsWith(SUBAGENTS_MOVED_NOTICE_PREFIX) ||
              item.id.startsWith(MOVE_NOTICE_PREFIX) ||
              item.id.startsWith(SCHEDULE_PAUSE_NOTICE_PREFIX))
              ? sql<{ ordinal: number }>`
                  SELECT ordinal FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${item.threadId} ORDER BY ordinal DESC LIMIT 1
                `.pipe(
                  Effect.flatMap((rows) => turnItemPositions.normalize(item, rows[0]?.ordinal)),
                )
              : turnItemPositions.normalize(
                  item,
                  item.runId === null ? appendAfterRunOrdinal : runOrdinals.get(item.runId),
                  item.id === moveTurnItemToEnd,
                );
          const normalized = position.pipe(Effect.map((payload) => ({ ...event, payload })));
          return item.type === "user_input_request"
            ? normalized.pipe(Effect.flatMap(keepRecordedAnswer))
            : normalized;
        },
        { concurrency: 1 },
      );
    });

    const finishAppliedEvents = (
      storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
      effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2> = [],
    ) =>
      Effect.gen(function* () {
        const sequence = storedEvents.at(-1)?.sequence;
        if (sequence !== undefined) {
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            INSERT INTO orchestration_v2_projection_metadata (
              projection_name,
              schema_version,
              last_sequence,
              updated_at
            )
            VALUES (
              'thread-projections',
              ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
              ${sequence},
              ${now}
            )
            ON CONFLICT(projection_name)
            DO UPDATE SET
              schema_version = excluded.schema_version,
              last_sequence = excluded.last_sequence,
              updated_at = excluded.updated_at
          `;
        }
        const events = storedEvents.map((stored) => stored.event);
        // A steer fallback or restart continuation must run before the original run reports back.
        const pending = [...effects];
        for (const event of events) {
          if (event.type !== "run.updated" || !isTerminalRunStatus(event.payload.status)) continue;
          for (const completion of yield* threadSendCompletionEffects(sql, event.payload)) {
            pending.push(completion);
          }
          if (event.payload.status === "completed")
            pending.push(...(yield* scheduledRunEndEffects(sql, event.payload)));
        }
        if (pending.length > 0) yield* effectOutbox.enqueue(pending);
        const attachmentThreads = events.flatMap((event) =>
          event.type === "thread.created" ||
          event.type === "thread.archived" ||
          event.type === "thread.metadata-updated" ||
          event.type === "thread.deleted"
            ? [event.payload]
            : [],
        );
        const saves = [
          ...(attachmentThreads.length > 0
            ? [Effect.sync(() => attachmentThreads.forEach(resourceCleanup.trackThread))]
            : []),
          ...(pending.length > 0 ? [effectOutbox.notifyAvailable(pending.length)] : []),
          ...(projectionStore.prepareSubagentRankings
            ? [yield* projectionStore.prepareSubagentRankings(events)]
            : []),
          ...(projectionStore.prepareMessageBoxInvalidation
            ? [yield* projectionStore.prepareMessageBoxInvalidation(events)]
            : []),
        ];
        if (saves.length > 0)
          commitObservers.set(storedEvents, Effect.all(saves, { discard: true }));
      });

    const applyStoredEvents = (
      storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
      effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2> = [],
    ) =>
      Effect.forEach(storedEvents, (stored) => projectionStore.apply(stored.event), {
        concurrency: 1,
      }).pipe(Effect.andThen(finishAppliedEvents(storedEvents, effects)));

    type StreamedWrite = Pick<GroupWrite["input"], "commandId" | "events">;
    const applyNow = projectionStore.apply.now;
    const appendNow = eventStore.append.now;
    const normalizeNow = turnItemPositions.normalize.now;
    /**
     * Whether a write is only rows an agent streams, and none that `normalizeEvents` has to look
     * something up for. It then needs no more than its statements.
     */
    const isStreamedWrite = ({ events }: StreamedWrite) =>
      events.every(
        (event) =>
          isStreamedRowEvent(event) &&
          !possibleLinks.has(event.threadId) &&
          (event.type !== "turn-item.updated" || STREAMED_ITEM_TYPES.has(event.payload.type)),
      );
    /** `normalizeEvents`, `append` and `apply` for streamed writes, without the steps between. */
    const saveStreamed =
      applyNow === undefined || appendNow === undefined || normalizeNow === undefined
        ? undefined
        : (writes: ReadonlyArray<StreamedWrite>) =>
            NodeSqliteClient.direct(
              sql,
              (db) => {
                const slices = writes.map(({ commandId, events }) =>
                  appendNow(db, {
                    ...(commandId === undefined ? {} : { commandId }),
                    events: events.map((event) => {
                      if (event.type !== "turn-item.updated") return event;
                      const payload = normalizeNow(
                        db,
                        boundToolOutputForStorage(boundCommandOutputForStorage(event.payload)),
                      );
                      return payload === event.payload ? event : { ...event, payload };
                    }),
                  }),
                );
                const rows: Array<StreamedRowEvent> = [];
                let length = 0;
                for (const slice of slices) {
                  for (const { event } of slice) {
                    if (!isStreamedRowEvent(event)) continue;
                    rows.push(event);
                    length += encodedPayloadLength(event.payload);
                  }
                }
                // A screenshot can take several milliseconds each to log, project and commit.
                // Let readers in between the copies, still holding the transaction and the
                // same place in line. As in moveLine, avoid an extra round for a waiting Stop.
                if (length >= 2_000_000 && !line.some(({ group }) => group === undefined)) {
                  return Effect.gen(function* () {
                    yield* Effect.yieldNow;
                    yield* NodeSqliteClient.direct(
                      sql,
                      (writer) => applyNow(writer, rows),
                      identity,
                    );
                    if (!line.some(({ group }) => group === undefined)) yield* Effect.yieldNow;
                    return slices;
                  });
                }
                applyNow(db, rows);
                return Effect.succeed(slices);
              },
              identity,
            ).pipe(Effect.flatten);

    const writeEffect = Effect.fn("orchestrationV2.EventSink.write")(function* (
      input: Parameters<EventSinkV2Shape["writeWithEffects"]>[0] & {
        readonly unlessMovedRunId?: RunId;
        readonly appendAfterRunOrdinal?: number;
        readonly prepareEvents?: Parameters<EventSinkV2Shape["write"]>[0]["prepareEvents"];
        /** Set when the caller already has its turn. */
        readonly place?: Place;
        readonly shared?: () =>
          | Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, Cause.Cause<unknown>>
          | undefined;
      },
    ) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.command_id": input.commandId ?? null,
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.thread_id": input.events[0]?.threadId ?? null,
      });

      return yield* commitThenPublish(
        Effect.gen(function* () {
          // Decide inside the write transaction: an account move can commit while an
          // adapter failure is in flight. Ordinary turns keep their late failure events.
          if (
            input.unlessMovedRunId !== undefined &&
            (yield* EffectOutbox.movedRun(effectOutbox, input.unlessMovedRunId))
          )
            return [];
          if (input.shared !== undefined && saveStreamed !== undefined && isStreamedWrite(input)) {
            const [stored = []] = yield* saveStreamed([input]);
            yield* finishAppliedEvents(stored);
            return stored;
          }
          const events =
            input.prepareEvents === undefined ? input.events : yield* input.prepareEvents;
          const normalized = yield* normalizeEvents(
            input.guardPendingUserInputCancellations === true
              ? yield* guardUserInputCancellations(events)
              : events,
            input,
          );
          const committed = yield* eventStore.append({
            ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
            events: normalized,
          });
          yield* applyStoredEvents(committed, input.effects);
          return committed;
        }).pipe(
          // Every streamed agent event is a write, so its statements would
          // dominate the trace file. This span and its sql.transaction span
          // still time each write, including the commit.
          Effect.withTracerEnabled(false),
        ),
        publishStoredEvents,
        input.place,
        input.shared,
      );
    });

    const toWriteError = (
      input: Parameters<EventSinkV2Shape["write"]>[0],
      cause: unknown,
    ): EventSinkV2Error =>
      new EventSinkWriteError({
        eventCount: input.events.length,
        ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
        cause,
      });

    /** The writes from `start` on that `saveStreamed` may take, up to the first it may not. */
    const streamedFrom = (writes: ReadonlyArray<GroupWrite>, start: number) => {
      let end = start;
      while (end < writes.length && isStreamedWrite(writes[end]!.input)) end += 1;
      return writes.slice(start, end).map(({ input }) => input);
    };

    /** Saves the write whose turn it is, and those right behind it that fit, together. */
    const saveShared = Effect.fn("orchestrationV2.EventSink.writeBatch")(function* (
      place: Place,
      first: GroupWrite,
    ) {
      const others: Array<Place> = [];
      const settled = Deferred.makeUnsafe<void>();
      const settle = () => {
        for (const other of others) other.saving = undefined;
        Deferred.doneUnsafe(settled, Exit.void);
      };
      const { slices } = yield* saveThenPublish(
        Effect.gen(function* () {
          // Chosen once the writer is free, so what arrived meanwhile comes along. They stay in
          // the line until they are saved: if this fails or is stopped, nothing has happened.
          const { sharers } = sharersAtHead(1, first.input.events.length);
          const writes = [first];
          for (const other of line.slice(0, sharers)) {
            other.saving = settled;
            others.push(other);
            writes.push(other.group!);
          }
          const slices: Array<ReadonlyArray<OrchestrationV2StoredEvent>> = [];
          const allCommitted: Array<OrchestrationV2StoredEvent> = [];
          for (let index = 0; index < writes.length;) {
            const streamed = streamedFrom(writes, index);
            if (saveStreamed !== undefined && streamed.length > 0) {
              index += streamed.length;
              for (const stored of yield* saveStreamed(streamed)) {
                slices.push(stored);
                for (const row of stored) allCommitted.push(row);
              }
              continue;
            }
            const { input } = writes[index++]!;
            const normalized = yield* normalizeEvents(
              input.guardPendingUserInputCancellations === true
                ? yield* guardUserInputCancellations(input.events)
                : input.events,
              input,
            );
            const committed = yield* eventStore.append({
              ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
              events: normalized,
            });
            yield* Effect.forEach(committed, (stored) => projectionStore.apply(stored.event), {
              concurrency: 1,
            });
            slices.push(committed);
            for (const stored of committed) allCommitted.push(stored);
          }
          yield* finishAppliedEvents(allCommitted, []);
          return { slices, allCommitted };
        }).pipe(Effect.withTracerEnabled(false)),
        ({ allCommitted }) => publishStoredEvents(allCommitted),
        {
          saved: ({ slices }) => {
            if (others.some(({ group }) => group!.threadId !== place.landed)) {
              place.landed = undefined;
            }
            line.splice(0, others.length);
            others.forEach((other, index) => {
              Deferred.doneUnsafe(other.turn, Exit.succeed(slices[index + 1]!));
            });
            settle();
          },
          rolledBack: (cause) => {
            // One bad write must not fail the others, so each goes by itself, still in order.
            if (!Cause.hasInterruptsOnly(cause)) {
              for (const other of others) other.group = undefined;
            }
            settle();
          },
        },
      );
      return slices[0]!;
    });

    const writeGrouped = (
      input: Parameters<EventSinkV2Shape["write"]>[0],
    ): Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, EventSinkV2Error> => {
      const threadId = input.events[0]?.threadId;
      if (threadId === undefined) return Effect.succeed([]);
      const save = (place?: Place) =>
        writeEffect({
          ...input,
          effects: [],
          ...(place === undefined
            ? {}
            : {
                place,
                shared: () =>
                  place.group !== undefined && line[0]?.group !== undefined
                    ? saveShared(place, place.group)
                    : undefined,
              }),
        }).pipe(Effect.mapError((cause) => toWriteError(input, cause)));
      return Effect.uninterruptibleMask((restore) =>
        Effect.withFiber((fiber) => {
          if (insideTransaction(fiber.context)) return restore(save());
          const place = enterLine({ input, threadId });
          return restore(awaitTurn(place)).pipe(
            Effect.flatMap((stored) =>
              stored === undefined ? restore(save(place)) : Effect.succeed(stored),
            ),
            Effect.ensuring(leaveLine(place)),
          );
        }),
      );
    };

    const writeIfRunCurrentEffect = Effect.fn("orchestrationV2.EventSink.writeIfRunCurrent")(
      function* (input: Parameters<EventSinkV2Shape["writeIfRunCurrent"]>[0]) {
        yield* Effect.annotateCurrentSpan({
          "orchestration_v2.command_id": input.commandId ?? null,
          "orchestration_v2.event_count": input.events.length,
          "orchestration_v2.run_id": input.runId,
          "orchestration_v2.thread_id": input.threadId,
        });

        return yield* commitThenPublish(
          Effect.gen(function* () {
            const rows = yield* sql<{
              readonly status: string;
              readonly active_attempt_id: string | null;
              readonly work_started_at: string | null;
            }>`
            SELECT
              status,
              json_extract(payload_json, '$.activeAttemptId') AS active_attempt_id,
              json_extract(payload_json, '$.workStartedAt') AS work_started_at
            FROM orchestration_v2_projection_runs
            WHERE run_id = ${input.runId}
              AND thread_id = ${input.threadId}
            LIMIT 1
          `;
            const current = rows[0];
            if (
              current === undefined ||
              current.status !== input.expectedStatus ||
              current.active_attempt_id !== input.activeAttemptId ||
              (input.expectedRuntimeMode !== undefined &&
                (yield* sql<{ readonly runtime_mode: string }>`
                  SELECT runtime_mode
                  FROM orchestration_v2_projection_threads
                  WHERE thread_id = ${input.threadId}
                `)[0]?.runtime_mode !== input.expectedRuntimeMode) ||
              // An interrupt can close the stream as a failure. The move owns the source
              // outcome once its command commits, including failures already in flight.
              (input.events.some(
                (event) =>
                  (event.type === "run.updated" && event.payload.status === "failed") ||
                  (event.type === "provider-turn.updated" && event.payload.status === "failed") ||
                  (event.type === "turn-item.updated" && event.payload.type === "error"),
              ) &&
                (yield* EffectOutbox.pendingAccountMove(effectOutbox, input.runId)) !== undefined)
            ) {
              return {
                committed: false as const,
                storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
              };
            }

            // A provider lifecycle update carries the run it started with. A user message
            // can restart its clock while waiting. Publish the committed start to clients too.
            const workStartedAt = current.work_started_at;
            const events =
              workStartedAt === null
                ? input.events
                : input.events.map((event) =>
                    event.type === "run.updated" && event.payload.id === input.runId
                      ? {
                          ...event,
                          payload: {
                            ...event.payload,
                            workStartedAt: DateTime.makeUnsafe(workStartedAt),
                          },
                        }
                      : event,
                  );
            const normalized = yield* normalizeEvents(
              input.guardPendingUserInputCancellations === true
                ? yield* guardUserInputCancellations(events)
                : events,
              input,
            );
            const storedEvents = yield* eventStore.append({
              ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
              events: normalized,
            });
            yield* applyStoredEvents(storedEvents, input.effects);
            return { committed: true as const, storedEvents };
          }),
          (result) => (result.committed ? publishStoredEvents(result.storedEvents) : Effect.void),
        );
      },
    );

    const writeIfProviderThreadOwnerEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfProviderThreadOwner",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfProviderThreadOwner"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.command_id": input.commandId ?? null,
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.provider_thread_id": input.providerThreadId,
        "orchestration_v2.run_id": input.runId,
        "orchestration_v2.active_attempt_id": input.activeAttemptId,
        "orchestration_v2.expected_last_run_ordinal": input.expectedLastRunOrdinal,
      });

      return yield* commitThenPublish(
        Effect.gen(function* () {
          const rows = yield* sql<{
            readonly active_attempt_id: string | null;
            readonly last_run_ordinal: number | null;
          }>`
            SELECT
              json_extract(r.payload_json, '$.activeAttemptId') AS active_attempt_id,
              p.last_run_ordinal
            FROM orchestration_v2_projection_provider_threads p
            JOIN orchestration_v2_projection_runs r
              ON r.run_id = ${input.runId}
             AND r.thread_id = p.thread_id
            WHERE p.provider_thread_id = ${input.providerThreadId}
            LIMIT 1
          `;
          const current = rows[0];
          if (
            current === undefined ||
            current.active_attempt_id !== input.activeAttemptId ||
            current.last_run_ordinal !== input.expectedLastRunOrdinal
          ) {
            return {
              committed: false as const,
              storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
            };
          }

          const normalized = yield* normalizeEvents(
            input.guardPendingUserInputCancellations === true
              ? yield* guardUserInputCancellations(input.events)
              : input.events,
            input,
          );
          const storedEvents = yield* eventStore.append({
            ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
            events: normalized,
          });
          yield* applyStoredEvents(storedEvents, input.effects);
          return { committed: true as const, storedEvents };
        }),
        (result) => (result.committed ? publishStoredEvents(result.storedEvents) : Effect.void),
      );
    });

    // Appends the events only if the stored payload still matches, in one transaction.
    const writeIfStoredPayloadMatches = <E>(
      readStoredPayload: Effect.Effect<ReadonlyArray<{ readonly payload_json: string }>, E>,
      expectedJson: string,
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      equivalent?: (stored: string, expected: string) => boolean,
    ) =>
      commitThenPublish(
        Effect.gen(function* () {
          const rows = yield* readStoredPayload;
          const stored = rows[0]?.payload_json;
          if (
            stored === undefined ||
            (stored !== expectedJson && !equivalent?.(stored, expectedJson))
          ) {
            return {
              committed: false as const,
              storedEvents: [] as ReadonlyArray<OrchestrationV2StoredEvent>,
            };
          }

          const normalized = yield* normalizeEvents(events);
          const storedEvents = yield* eventStore.append({ events: normalized });
          yield* applyStoredEvents(storedEvents);
          return { committed: true as const, storedEvents };
        }),
        (result) => (result.committed ? publishStoredEvents(result.storedEvents) : Effect.void),
      );

    const writeIfProviderThreadUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfProviderThreadUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfProviderThreadUnchanged"]>[0]) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.event_count": input.events.length,
        "orchestration_v2.provider_thread_id": input.expected.id,
      });
      const expectedJson = yield* ProjectionStore.encodeProviderThreadPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        Effect.suspend(() => {
          const since = input.unchangedSince?.();
          return sql<{ readonly payload_json: string }>`
            SELECT payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE provider_thread_id = ${input.expected.id}
              ${
                since === undefined
                  ? sql``
                  : sql`AND NOT EXISTS (
                SELECT 1 FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
                WHERE application_event_version = 2 AND aggregate_kind = 'thread'
                  AND stream_id = ${since.threadId} AND sequence > ${since.sequence}
                  AND event_type = 'provider-thread.updated'
                  AND json_extract(payload_json, '$.id') = ${input.expected.id}
              )`
              }
            LIMIT 1
          `;
        }),
        expectedJson,
        input.events,
        sameProviderPayload,
      );
    });

    const writeIfTurnItemUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfTurnItemUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfTurnItemUnchanged"]>[0]) {
      const expectedJson = yield* ProjectionStore.encodeTurnItemPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT CASE WHEN type = 'assistant_message' THEN rtrim(payload_json)
            ELSE payload_json END AS payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
      );
    });

    const writeIfSubagentUnchangedEffect = Effect.fn(
      "orchestrationV2.EventSink.writeIfSubagentUnchanged",
    )(function* (input: Parameters<EventSinkV2Shape["writeIfSubagentUnchanged"]>[0]) {
      const expectedJson = yield* ProjectionStore.encodeSubagentPayload(input.expected);
      return yield* writeIfStoredPayloadMatches(
        sql<{ readonly payload_json: string }>`
          SELECT payload_json
          FROM orchestration_v2_projection_subagents
          WHERE subagent_id = ${input.expected.id}
          LIMIT 1
        `,
        expectedJson,
        input.events,
      );
    });

    const existingCommandResult = (commandId: CommandId) =>
      Effect.gen(function* () {
        const existing = yield* commandReceipts.getByCommandId(commandId);
        if (Option.isNone(existing)) {
          return yield* Effect.die(
            new Error(`Command receipt ${commandId} disappeared during its transaction.`),
          );
        }
        const storedEvents = yield* eventStore.readByCommandId({ commandId }).pipe(
          Stream.runCollect,
          Effect.map((events): ReadonlyArray<OrchestrationV2StoredEvent> => Array.from(events)),
        );
        return { receipt: existing.value, storedEvents };
      });

    const readLinkThread = (threadId: ThreadId) =>
      projectionStore.getThread(threadId).pipe(
        Effect.catchTags({
          ProjectionStoreThreadNotFoundError: () => Effect.succeed(undefined),
        }),
      );

    if (possibleLinks.size > 0) {
      const threads = (yield* Effect.forEach(possibleLinks, (id) =>
        readLinkThread(id).pipe(Effect.orElseSucceed(() => undefined)),
      )).filter((thread) => thread !== undefined);
      for (const thread of threads) {
        syncLinkedThread(thread.id, thread);
      }
      if (linkFiles !== undefined) yield* linkFiles.remember(threads);
    }
    registerThreadLinkAndLineageCheck(linkAndLineageCheck);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => unregisterThreadLinkAndLineageCheck(linkAndLineageCheck)),
    );

    const cancelFormerPeerRuns = Effect.fnUntraced(function* (
      key: string,
      member: OrchestrationV2AppThread,
      now: DateTime.Utc,
      selection:
        | { readonly linkIds: ReadonlyArray<CommandId> }
        | { readonly consumed: ReadonlyArray<RunId> },
    ) {
      if (linksOf(member).length === 0 || member.archivedAt !== null || member.deletedAt !== null)
        return [];
      const consumed = "consumed" in selection ? selection.consumed : undefined;
      const linkIds = "linkIds" in selection ? selection.linkIds : undefined;
      const rows = yield* sql<{ run_id: RunId; link_id: string | null }>`
        SELECT r.run_id, json_extract(m.payload_json, '$.linkedPeer.linkId') AS link_id
        FROM orchestration_v2_projection_runs r
        JOIN orchestration_v2_projection_messages m
          ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
        WHERE r.thread_id = ${member.id} AND r.status = 'queued'
          AND json_type(m.payload_json, '$.linkedPeer') = 'object'
      `;
      const runIds = rows
        .filter(({ run_id, link_id }) =>
          consumed !== undefined
            ? consumed.includes(run_id)
            : link_id !== null && (linkIds?.includes(CommandId.make(link_id)) ?? false),
        )
        .map(({ run_id }) => run_id);
      if (runIds.length === 0) return [];
      const { runs, attempts, nodes, turnItems } = yield* projectionStore.getThreadRecords(
        member.id,
        ["runs", "attempts", "nodes", "turnItems"],
        { runIds, turnItemRunIds: runIds, turnItemTypes: ["user_message"] },
      );
      const eventBase = (id: string) => ({
        id: EventId.make(`link-unlink:${key}:${id}`),
        threadId: member.id,
        occurredAt: now,
      });
      return [
        ...runs
          .filter((run) => run.status === "queued" && runIds.includes(run.id))
          .map((run) => ({
            ...eventBase(run.id),
            type: "run.updated" as const,
            payload: {
              ...run,
              status: "cancelled" as const,
              completedAt: now,
              queuePosition: null,
              retainQueuedMessage: true as const,
            },
          })),
        ...attempts
          .filter((attempt) => runIds.includes(attempt.runId) && attempt.status === "pending")
          .map((attempt) => ({
            ...eventBase(attempt.id),
            type: "run-attempt.updated" as const,
            payload: { ...attempt, status: "cancelled" as const, completedAt: now },
          })),
        ...nodes
          .filter(
            (node) =>
              node.runId !== null && runIds.includes(node.runId) && node.status === "pending",
          )
          .map((node) => ({
            ...eventBase(node.id),
            type: "node.updated" as const,
            payload: { ...node, status: "cancelled" as const, completedAt: now },
          })),
        ...turnItems
          .filter(
            (item) =>
              item.type === "user_message" &&
              item.runId !== null &&
              runIds.includes(item.runId) &&
              item.linkedPeer !== undefined,
          )
          .map((item) => ({
            ...eventBase(item.id),
            type: "turn-item.updated" as const,
            payload: {
              ...item,
              status: consumed === undefined ? ("cancelled" as const) : ("completed" as const),
              completedAt: now,
              updatedAt: now,
            },
          })),
      ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
    });

    /** Puts held messages that `cancelFormerPeerRuns` consumed back, while their link lives. */
    const holdPeerRunsAgain = Effect.fnUntraced(function* (
      key: string,
      member: OrchestrationV2AppThread,
      now: DateTime.Utc,
      runIds: ReadonlyArray<RunId>,
    ) {
      if (member.archivedAt !== null || member.deletedAt !== null) return [];
      const { runs, attempts, nodes, turnItems } = yield* projectionStore.getThreadRecords(
        member.id,
        ["runs", "attempts", "nodes", "turnItems"],
        { runIds, turnItemRunIds: runIds, turnItemTypes: ["user_message"] },
      );
      const eventBase = (id: string) => ({
        id: EventId.make(`link-returned:${key}:${id}`),
        threadId: member.id,
        occurredAt: now,
      });
      return runs.flatMap((run): Array<OrchestrationV2DomainEvent> => {
        const { retainQueuedMessage, ...queued } = run;
        const item = turnItems.find(
          (candidate) =>
            candidate.type === "user_message" &&
            candidate.runId === run.id &&
            candidate.linkedPeer !== undefined &&
            linkById(member, candidate.linkedPeer.linkId) !== undefined,
        );
        if (
          item === undefined ||
          run.status !== "cancelled" ||
          !retainQueuedMessage ||
          !runIds.includes(run.id)
        )
          return [];
        return [
          {
            ...eventBase(run.id),
            type: "run.updated",
            payload: {
              ...queued,
              status: "queued",
              completedAt: null,
              queuePosition: queueSlot(run.ordinal),
            },
          },
          ...attempts
            .filter((attempt) => attempt.runId === run.id)
            .map((attempt) => ({
              ...eventBase(attempt.id),
              type: "run-attempt.updated" as const,
              payload: { ...attempt, status: "pending" as const, completedAt: null },
            })),
          ...nodes
            .filter((node) => node.runId === run.id)
            .map((node) => ({
              ...eventBase(node.id),
              type: "node.updated" as const,
              payload: { ...node, status: "pending" as const, completedAt: null },
            })),
          {
            ...eventBase(item.id),
            type: "turn-item.updated",
            payload: { ...item, status: "pending", completedAt: null, updatedAt: now },
          },
        ];
      });
    });

    /** Ends `link` on both of its chats; `self` may be a fresher copy of one of them. */
    const endLink = Effect.fnUntraced(function* (
      key: string,
      link: ThreadLink,
      now: DateTime.Utc,
      updated: Map<ThreadId, OrchestrationV2AppThread>,
      self?: OrchestrationV2AppThread,
    ) {
      const members: OrchestrationV2AppThread[] = [];
      for (const memberId of link.memberIds) {
        const member =
          updated.get(memberId) ?? (self?.id === memberId ? self : yield* readLinkThread(memberId));
        if (member !== undefined && linkById(member, link.id) !== undefined) members.push(member);
      }
      const events: OrchestrationV2DomainEvent[] = [];
      for (const member of members) {
        const peer = members.find((candidate) => candidate.id !== member.id);
        updated.set(
          member.id,
          withThreadLinks(
            member,
            linksOf(member).filter((entry) => entry.id !== link.id),
          ),
        );
        if (isRemoteLink(link)) {
          // The peer is on another computer: this chat is the only member here.
          events.push(
            ...(yield* cancelFormerPeerRuns(`${key}:${link.id}`, member, now, {
              linkIds: [link.id],
            })),
            remoteLinkNotice(
              `${key}:${link.id}`,
              member,
              `Unlinked from “${linkPeerTitle(link.remote.peerName)}”`,
              now,
            ),
          );
          continue;
        }
        if (peer === undefined) continue;
        events.push(
          ...(yield* cancelFormerPeerRuns(`${key}:${link.id}`, member, now, {
            linkIds: [link.id],
          })),
          threadLinkNotice(`${key}:${link.id}`, member, peer, false, now),
        );
      }
      return events;
    });

    /**
     * Resumes `seeds` on both of their chats with fresh counters, and with them every link of
     * those chats paused at the same moment: a chat's limit pauses all its links at once, and
     * any one Continue or owner message resumes them together. Returns the chats it resumed.
     */
    const resumeLinks = Effect.fnUntraced(function* (
      seeds: ReadonlyArray<ThreadLink>,
      load: (threadId: ThreadId) => Effect.Effect<OrchestrationV2AppThread | undefined, unknown>,
      updated: Map<ThreadId, OrchestrationV2AppThread>,
    ) {
      const queue = [...seeds];
      const done = new Set<CommandId>();
      const resumed = new Set<ThreadId>();
      while (queue.length > 0) {
        const link = queue.pop()!;
        if (done.has(link.id)) continue;
        done.add(link.id);
        for (const memberId of link.memberIds) {
          const member = yield* load(memberId);
          const copy = linkById(member, link.id);
          if (member === undefined || copy === undefined) continue;
          updated.set(member.id, withLink(member, activeLinkAfterOwnerInput(copy)));
          if (copy.pausedAt === undefined) continue;
          resumed.add(member.id);
          for (const sibling of linksOf(member))
            if (sibling.pausedAt === copy.pausedAt && !done.has(sibling.id)) queue.push(sibling);
        }
      }
      return resumed;
    });

    const linkStateEvents = (
      key: string,
      updated: ReadonlyMap<ThreadId, OrchestrationV2AppThread>,
      now: DateTime.Utc,
      resumed: ReadonlySet<ThreadId> = new Set(),
    ) =>
      Array.from(updated.values(), (thread) =>
        threadLinkEvent(key, thread, now, resumed.has(thread.id)),
      );

    const planLinkCommand = Effect.fnUntraced(function* (
      input: ThreadLinkCommand,
      now: DateTime.Utc,
    ) {
      const thread = yield* readLinkThread(input.threadId);
      if (thread === undefined || thread.deletedAt !== null || thread.archivedAt !== null)
        return yield* new ThreadLinkError({ message: "This chat is unavailable." });

      if (input.action === "link") {
        const peer = yield* readLinkThread(input.peerThreadId);
        if (
          peer === undefined ||
          peer.id === thread.id ||
          [thread, peer].some(
            (member) =>
              member.deletedAt !== null ||
              member.archivedAt !== null ||
              isHelperThreadId(member.id) ||
              member.lineage.relationshipToParent === "subagent",
          )
        )
          return yield* new ThreadLinkError({ message: "Select two available chats." });
        if (linksOf(thread).some((link) => link.memberIds.includes(peer.id)))
          return yield* new ThreadLinkError({ message: "These chats are already linked." });
        if ([thread, peer].some((member) => linksOf(member).length >= THREAD_LINKS_LIMIT))
          return yield* new ThreadLinkError({
            message: `A chat can have up to ${THREAD_LINKS_LIMIT} links.`,
          });
        const shells = yield* Effect.forEach([thread, peer], (member) =>
          projectionStore.getThreadShell(member.id),
        );
        if (shells.some((shell) => shell?.comparison != null))
          return yield* new ThreadLinkError({ message: "Comparison chats cannot be linked." });
        const workspaceOwner = [thread, peer].find(
          (member) => member.id === input.workspaceThreadId,
        );
        if (input.workspaceThreadId !== null && workspaceOwner === undefined)
          return yield* new ThreadLinkError({ message: "Select one of the two chat folders." });
        const directory =
          workspaceOwner === undefined
            ? null
            : (workspaceOwner.worktreePath ??
              Option.getOrUndefined(yield* projectStore.get(workspaceOwner.projectId))
                ?.workspaceRoot ??
              null);
        const link: ThreadLink = {
          // The command id stays the idempotency key; the link gets its own random id.
          id: CommandId.make(NodeCrypto.randomUUID()),
          anchorThreadId: thread.id,
          memberIds: [thread.id, peer.id],
          workspace: { ownerThreadId: workspaceOwner?.id ?? null, directory },
          waking: "unlimited",
        };
        possibleLinks.add(thread.id);
        possibleLinks.add(peer.id);
        return [thread, peer].flatMap((member) => [
          threadLinkEvent(
            input.commandId,
            withThreadLinks(member, [...linksOf(member), link]),
            now,
          ),
          threadLinkNotice(
            input.commandId,
            member,
            member.id === thread.id ? peer : thread,
            true,
            now,
          ),
        ]);
      }

      const link = linkById(thread, input.linkId);
      if (link === undefined)
        return yield* new ThreadLinkError({ message: "This link has changed." });
      const updated = new Map<ThreadId, OrchestrationV2AppThread>();
      if (input.action === "unlink") {
        const retained = yield* endLink(input.commandId, link, now, updated, thread);
        return [...linkStateEvents(input.commandId, updated, now), ...retained];
      }
      // Continue resumes this link, every link paused with it, and both chats' counters.
      const load = (threadId: ThreadId) =>
        updated.has(threadId)
          ? Effect.succeed(updated.get(threadId))
          : threadId === thread.id
            ? Effect.succeed(thread)
            : readLinkThread(threadId);
      yield* resumeLinks([link], load, updated);
      for (const memberId of link.memberIds) {
        const member = updated.get(memberId);
        if (member !== undefined) updated.set(memberId, withGuard(member, undefined));
      }
      return linkStateEvents(input.commandId, updated, now, new Set(updated.keys()));
    });

    const closeArchivedLinks = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
    ) {
      const closed = new Set<CommandId>();
      const changes: OrchestrationV2DomainEvent[] = [];
      for (const event of events) {
        if (event.type !== "thread.archived" && event.type !== "thread.deleted") continue;
        // A linked computer may belong to someone else. Schedules stay here,
        // paused in the same transaction that seals their chat against new turns.
        if (event.type === "thread.archived" && event.payload.movedTo?.linkId !== undefined) {
          yield* sql`
            UPDATE scheduled_tasks SET enabled = 0, next_run_at = NULL,
              updated_at = ${DateTime.formatIso(event.occurredAt)}
            WHERE thread_id = ${event.threadId} AND enabled = 1
          `;
        }
        if (!possibleLinks.has(event.threadId)) continue;
        const stored = yield* readLinkThread(event.threadId);
        const updated = new Map<ThreadId, OrchestrationV2AppThread>();
        const retained: OrchestrationV2DomainEvent[] = [];
        // Archive or delete ends every link the chat holds.
        for (const link of linksOf(stored)) {
          if (closed.has(link.id)) continue;
          closed.add(link.id);
          retained.push(
            ...(yield* endLink(
              event.id,
              link,
              event.occurredAt,
              updated,
              withLinkStateOf(event.payload, stored),
            )),
          );
        }
        changes.push(...linkStateEvents(event.id, updated, event.occurredAt), ...retained);
      }
      return changes.length === 0 ? events : [...events, ...changes];
    });

    const linkEventsForDelivery = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
      effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>,
      admittingMessage: boolean,
    ) {
      const delivering = effects.some(
        ({ request }) =>
          request.type === "provider-turn.start" ||
          request.type === "provider-turn.steer" ||
          request.type === "provider-turn.restart",
      );
      if (!admittingMessage && !delivering) return events;
      const incoming = events.find((event) =>
        event.type === "message.updated"
          ? admittingMessage && event.payload.linkedPeer !== undefined
          : delivering &&
            event.type === "turn-item.updated" &&
            event.payload.type === "user_message" &&
            event.payload.linkedPeer !== undefined &&
            event.payload.status === "completed",
      );
      const message =
        incoming?.type === "message.updated"
          ? incoming.payload
          : incoming?.type === "turn-item.updated" && incoming.payload.type === "user_message"
            ? incoming.payload
            : undefined;
      if (incoming === undefined || message?.linkedPeer === undefined) return events;
      const peer = message.linkedPeer;
      const senderId = message.senderThreadId;
      const target = yield* readLinkThread(incoming.threadId);
      const link = linkById(target, peer.linkId);
      // A chat on another computer has no sender thread here; its active link record stands in.
      const remote = peer.remote === true && senderId === undefined;
      const sender = senderId === undefined ? undefined : yield* readLinkThread(senderId);
      if (
        target === undefined ||
        link === undefined ||
        (remote
          ? !isRemoteLink(link) || link.remote.state !== "active"
          : sender === undefined ||
            isRemoteLink(link) ||
            !link.memberIds.includes(sender.id) ||
            linkById(sender, peer.linkId) === undefined ||
            sender.archivedAt !== null ||
            sender.deletedAt !== null ||
            exceededDispatchModeLimit(sender, target) !== undefined)
      )
        return yield* new ThreadLinkDeliveryBlocked({});
      if (!delivering) return events;
      if (peer.quiet === true || quietLinkTarget(target, link.id))
        return yield* new ThreadLinkDeliveryBlocked({});

      const pending = yield* sql<{ pending: number }>`
        SELECT 1 AS pending FROM orchestration_v2_projection_runtime_requests
        WHERE thread_id = ${target.id} AND status = 'pending' LIMIT 1
      `;
      if (pending.length > 0) return yield* new ThreadLinkDeliveryBlocked({});
      const messageId = "messageId" in message ? message.messageId : message.id;
      if (
        !effects.some(({ request }) =>
          request.type === "provider-turn.steer"
            ? request.messageId === messageId
            : (request.type === "provider-turn.start" ||
                request.type === "provider-turn.restart") &&
              request.runId === message.runId,
        )
      )
        return events;

      // Each side of a remote link counts from its own chat only.
      const anchorId =
        link.anchorThreadId === target.id || sender === undefined ? target.id : sender.id;
      // A declined steer can requeue the same message. Charge the logical
      // delivery once, using the same event identity across outbox recovery.
      const wakeKey = `wake:${link.id}:${messageId}`;
      const charged = yield* sql<{ seen: number }>`
        SELECT 1 AS seen FROM orchestration_events WHERE event_id = ${`link:${wakeKey}:${anchorId}`}
      `;
      if (charged.length > 0) return events;
      const at = DateTime.formatIso(incoming.occurredAt);
      const updated = new Map<ThreadId, OrchestrationV2AppThread>();
      const current = (thread: OrchestrationV2AppThread) =>
        updated.get(thread.id) ?? threadAfterEvents(thread, events);
      const pause = (thread: OrchestrationV2AppThread | undefined, linkId: CommandId) => {
        if (thread === undefined) return;
        const latest = current(thread);
        const copy = linkById(latest, linkId);
        if (copy !== undefined && copy.pausedAt === undefined)
          updated.set(thread.id, withLink(latest, { ...copy, pausedAt: at }));
      };

      // Per link: the anchor's copy counts wakes across this link, both directions.
      const anchor = current(anchorId === target.id || sender === undefined ? target : sender);
      const anchorLink = linkById(anchor, link.id)!;
      const wakes = (anchorLink.chatOnlyWakes ?? 0) + 1;
      updated.set(
        anchor.id,
        withLink(anchor, {
          ...anchorLink,
          chatOnlyWakes: wakes,
          chatOnlySince: anchorLink.chatOnlySince ?? at,
        }),
      );
      if (wakes >= CHAT_ONLY_WAKE_STREAK_LIMIT) {
        pause(target, link.id);
        pause(sender, link.id);
      }

      // Per chat: wakes into the target from all its links. The chat has no pause of its own:
      // at the limit every link delivering into it pauses with the same time, so each shows its
      // own Needs You row and Continue on any of them resumes the group, and the count restarts.
      const latestTarget = current(target);
      const guard = latestTarget.threadLinkGuard;
      const chatWakes = (guard?.chatOnlyWakes ?? 0) + 1;
      const streakSince = guard?.chatOnlySince ?? at;
      if (chatWakes < CHAT_ONLY_WAKE_STREAK_LIMIT) {
        updated.set(
          target.id,
          withGuard(latestTarget, { chatOnlyWakes: chatWakes, chatOnlySince: streakSince }),
        );
      } else {
        updated.set(target.id, withGuard(latestTarget, undefined));
        for (const entry of linksOf(current(target))) {
          for (const memberId of entry.memberIds) {
            const member =
              memberId === target.id
                ? target
                : memberId === sender?.id
                  ? sender
                  : yield* readLinkThread(memberId);
            if (member === undefined) continue;
            pause(member, entry.id);
            // A link with no wakes of its own starts its streak where the chat's began, so work
            // from before that streak cannot resume it.
            const latest = current(member);
            const copy = linkById(latest, entry.id);
            if (
              copy !== undefined &&
              entry.anchorThreadId === member.id &&
              copy.chatOnlySince === undefined
            )
              updated.set(member.id, withLink(latest, { ...copy, chatOnlySince: streakSince }));
          }
        }
      }
      return [...events, ...linkStateEvents(wakeKey, updated, incoming.occurredAt)];
    });

    /**
     * `previous` after the batch's thread events, with link state kept the way the projection
     * keeps it: a routine event's payload can predate a link change, so only a
     * `threadLinkChanged` event sets links or the guard.
     */
    function threadAfterEvents(
      previous: OrchestrationV2AppThread,
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
    ): OrchestrationV2AppThread {
      let thread = previous;
      for (const event of events) {
        const payload = event.payload;
        if (event.threadId !== previous.id || !("lineage" in payload && "runtimeMode" in payload))
          continue;
        thread =
          event.type === "thread.created"
            ? withLinkStateOf(payload, undefined)
            : "threadLinkChanged" in event && event.threadLinkChanged === true
              ? payload
              : withLinkStateOf(payload, thread);
      }
      return thread;
    }

    const linkEventsForActivity = Effect.fnUntraced(function* (
      events: ReadonlyArray<OrchestrationV2DomainEvent>,
    ) {
      const updated = new Map<ThreadId, OrchestrationV2AppThread>();
      const keys = new Map<ThreadId, { key: string; occurredAt: DateTime.Utc }>();
      const resumed = new Set<ThreadId>();
      const reset = new Set<ThreadId>();
      for (const event of events) {
        if (!possibleLinks.has(event.threadId) || reset.has(event.threadId)) continue;
        const user =
          event.type === "message.updated" &&
          event.payload.createdBy === "user" &&
          (event.payload.creationSource === "web" || event.payload.creationSource === "mobile") &&
          event.payload.role === "user" &&
          event.payload.scheduledTaskId === undefined;
        // Work is tool use in one of this chat's own runs; a runId-null item never counts.
        const tool =
          event.type === "turn-item.updated" &&
          event.payload.runId !== null &&
          isLinkWorkTool(event.payload);
        if (!user && !tool) continue;

        const stored = updated.get(event.threadId) ?? (yield* readLinkThread(event.threadId));
        if (stored === undefined) continue;
        const thread = updated.get(stored.id) ?? threadAfterEvents(stored, events);
        const links = linksOf(thread);
        const guard = thread.threadLinkGuard;
        if (links.length === 0) continue;
        // Nothing to reset: no counted wake on any link the chat anchors, no pause, no guard.
        const counted = (yield* Effect.forEach(links, (link) =>
          Effect.gen(function* () {
            const anchor =
              link.anchorThreadId === thread.id
                ? thread
                : (updated.get(link.anchorThreadId) ??
                  (yield* readLinkThread(link.anchorThreadId)));
            const copy = linkById(anchor, link.id);
            return anchor === undefined || copy === undefined ? undefined : { link, anchor, copy };
          }),
        )).filter(
          (entry): entry is NonNullable<typeof entry> =>
            entry !== undefined &&
            (entry.copy.chatOnlyWakes !== undefined || entry.copy.pausedAt !== undefined),
        );
        if (counted.length === 0 && guard === undefined) continue;

        let startedIso: string | null = null;
        if (tool && event.type === "turn-item.updated") {
          // A run this chat's own provider session started: not a queued run nothing started.
          const ownRun = yield* sql<{ own: number }>`
            SELECT 1 AS own FROM orchestration_v2_projection_runs r
            JOIN orchestration_v2_projection_provider_threads p
              ON p.provider_thread_id = r.provider_thread_id
            WHERE r.run_id = ${event.payload.runId} AND r.thread_id = ${thread.id}
              AND p.thread_id = ${thread.id} AND r.status <> 'queued'
              AND json_extract(r.payload_json, '$.startedAt') IS NOT NULL
          `;
          if (ownRun.length === 0) continue;
          const startedAt = event.payload.startedAt;
          startedIso = startedAt === null ? null : DateTime.formatIso(startedAt);
          if (startedIso === null) continue;
          const existing = yield* sql<{ payload_json: string }>`
            SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${event.payload.id}
          `;
          const previous =
            existing[0] === undefined
              ? undefined
              : Option.getOrUndefined(decodeLinkActivityItem(existing[0].payload_json));
          if (previous !== undefined && previous.runId !== null && isLinkWorkTool(previous))
            continue;
        }
        if (user && event.type === "message.updated") {
          const existing = yield* sql<{ seen: number }>`
            SELECT 1 AS seen FROM orchestration_v2_projection_messages WHERE message_id = ${event.payload.id}
          `;
          if (existing.length > 0) continue;
        }
        // Ingestion can commit a tool start after the wake that observed the streak, so a tool
        // resets only a streak it started within. A paused link with no streak start of its own
        // takes its pause as the start.
        const within = (since: string | undefined, pausedAt: string | undefined) =>
          startedIso === null ||
          (startedIso >= (since ?? pausedAt ?? "") &&
            (pausedAt === undefined || startedIso <= pausedAt));
        const load = (threadId: ThreadId) =>
          updated.has(threadId)
            ? Effect.succeed(updated.get(threadId))
            : Effect.map(
                threadId === thread.id
                  ? Effect.succeed<OrchestrationV2AppThread | undefined>(thread)
                  : readLinkThread(threadId),
                (loaded) => (loaded === undefined ? undefined : threadAfterEvents(loaded, events)),
              );
        let changed = false;
        for (const { link, copy } of counted) {
          if (!within(copy.chatOnlySince, copy.pausedAt)) continue;
          changed = true;
          for (const id of yield* resumeLinks([link], load, updated)) resumed.add(id);
        }
        if (guard !== undefined && within(guard.chatOnlySince, undefined)) {
          updated.set(thread.id, withGuard(updated.get(thread.id) ?? thread, undefined));
          changed = true;
        }
        for (const id of updated.keys())
          if (!keys.has(id)) keys.set(id, { key: event.id, occurredAt: event.occurredAt });
        if (changed) reset.add(thread.id);
      }
      if (updated.size === 0) return events;
      return [
        ...events,
        ...Array.from(updated.values(), (thread) => {
          const { key, occurredAt } = keys.get(thread.id)!;
          return threadLinkEvent(key, thread, occurredAt, resumed.has(thread.id));
        }),
      ];
    });

    const sinkScope = yield* Effect.scope;
    const unrecordedTurns = new Map<RunAttemptId, Effect.Effect<void>>();
    const interruptStartedTurn = Effect.fnUntraced(function* (
      command: { readonly commandId: CommandId; readonly threadId: ThreadId },
      attemptId: RunAttemptId,
    ) {
      const turns = yield* sql<{
        readonly turn_id: string;
        readonly provider_thread_id: string;
        readonly session_id: string | null;
      }>`
        SELECT turn.provider_turn_id AS turn_id, turn.provider_thread_id,
          json_extract(owner.payload_json, '$.providerSessionId') AS session_id
        FROM orchestration_v2_projection_provider_turns AS turn
        JOIN orchestration_v2_projection_provider_threads AS owner
          ON owner.provider_thread_id = turn.provider_thread_id
        WHERE turn.thread_id = ${command.threadId} AND turn.run_attempt_id = ${attemptId}
          AND turn.status = 'running'
      `;
      const interrupts = turns.flatMap((turn): Array<EffectOutbox.PendingOrchestrationEffectV2> =>
        turn.session_id === null
          ? []
          : [
              {
                id: `effect:${command.commandId}:provider-turn.interrupt:${turn.turn_id}`,
                commandId: command.commandId,
                threadId: command.threadId,
                request: {
                  type: "provider-turn.interrupt",
                  providerSessionId: ProviderSessionId.make(turn.session_id),
                  providerThreadId: ProviderThreadId.make(turn.provider_thread_id),
                  providerTurnId: ProviderTurnId.make(turn.turn_id),
                },
              },
            ],
      );
      yield* effectOutbox.enqueue(interrupts);
      return interrupts.length;
    });

    const commitCommandEffect = Effect.fn("orchestrationV2.EventSink.commitCommand")(function* (
      input: Parameters<EventSinkV2Shape["commitCommand"]>[0] & {
        readonly linkCommand?: ThreadLinkCommand;
      },
    ) {
      const result = yield* commitThenPublish(
        Effect.gen(function* () {
          if (input.steerGuard !== undefined) {
            const guard = input.steerGuard;
            const rows = yield* sql<{ readonly valid: number }>`
              SELECT 1 AS valid FROM orchestration_v2_projection_runs target
              JOIN orchestration_v2_projection_provider_turns turn
                ON turn.run_attempt_id = json_extract(target.payload_json, '$.activeAttemptId')
              JOIN orchestration_v2_projection_runs queued ON queued.run_id = ${guard.queuedRunId}
              WHERE target.thread_id = ${input.threadId} AND target.run_id = ${guard.runId}
                AND target.status = 'running'
                AND json_extract(target.payload_json, '$.activeAttemptId') = ${guard.attemptId}
                AND turn.provider_turn_id = ${guard.providerTurnId} AND turn.status = 'running'
                AND queued.thread_id = ${input.threadId} AND queued.status = 'queued'
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runtime_requests request
                  WHERE request.thread_id = ${input.threadId}
                    AND request.provider_turn_id = ${guard.providerTurnId}
                    AND request.status = 'pending'
                )
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items item
                  WHERE item.thread_id = ${input.threadId} AND item.run_id = ${guard.runId}
                    AND item.type = 'compaction' AND item.status IN ('pending', 'running', 'waiting')
                )
              LIMIT 1
            `;
            if (rows.length === 0) {
              return yield* new EventSinkWriteError({
                eventCount: input.events.length,
                commandId: input.commandId,
              });
            }
          }
          if (input.expectedTurnRunId !== undefined) {
            const [begun] = yield* sql<{ readonly run_id: string }>`
              SELECT run_id FROM orchestration_v2_projection_runs
              WHERE thread_id = ${input.threadId} AND status IN ('running', 'waiting')
                AND run_id IS NOT ${input.expectedTurnRunId}
              LIMIT 1
            `;
            if (begun !== undefined) return yield* new TurnBeganSinceError({});
          }
          const reserved = yield* commandReceipts.insertIfAbsent({
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: 0,
            status: "accepted",
            error: null,
          });
          if (!reserved) {
            const existing = yield* existingCommandResult(input.commandId);
            return {
              ...existing,
              committed: false as const,
              cancelledEffectIds: [],
              interrupts: 0,
            };
          }

          if (input.linkActor !== undefined && possibleLinks.has(input.threadId)) {
            const target = yield* readLinkThread(input.threadId);
            if (
              target !== undefined &&
              deniesLinkedThreadMutation(target, input.linkActor, input.commandType)
            )
              return yield* new ThreadLinkMutationDenied({});
          }

          const events =
            input.linkCommand === undefined
              ? yield* closeArchivedLinks(input.events)
              : yield* planLinkCommand(input.linkCommand, input.acceptedAt);
          // A failed run can have its automatic retry cancelled or consumed while
          // git is capturing files. Attach the checkpoint to the current row inside
          // this transaction so a stale snapshot cannot schedule a second retry.
          const failedCapture =
            input.commandType === "checkpoint.capture"
              ? events.find(
                  (event) => event.type === "run.updated" && event.payload.status === "failed",
                )
              : undefined;
          let currentEvents = events;
          if (failedCapture?.type === "run.updated") {
            const [row] = yield* sql<{ payload_json: string }>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${input.threadId} AND run_id = ${failedCapture.payload.id} AND status = 'failed'
            `;
            if (row === undefined)
              return yield* new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: events.length,
              });
            const current = yield* ProjectionStore.decodeRunPayload(row.payload_json);
            const payload = { ...current, checkpointId: failedCapture.payload.checkpointId };
            currentEvents = events.map((event) =>
              event === failedCapture ? { ...failedCapture, payload } : event,
            );
          }
          // The start marks its thread active on its own, often after this Stop read the chat.
          const stoppedRun =
            input.cancelUnsettledEffects?.stoppedAttemptId === undefined
              ? undefined
              : currentEvents.find(
                  (event): event is Extract<OrchestrationV2DomainEvent, { type: "run.updated" }> =>
                    event.type === "run.updated" && event.payload.status === "interrupted",
                );
          if (stoppedRun !== undefined && stoppedRun.payload.providerThreadId !== null) {
            const rows = yield* sql<{ readonly payload_json: string }>`
              SELECT payload_json FROM orchestration_v2_projection_provider_threads
              WHERE provider_thread_id = ${stoppedRun.payload.providerThreadId}
            `;
            for (const row of rows) {
              const started = yield* ProjectionStore.decodeProviderThreadPayload(row.payload_json);
              if (
                started.status !== "active" ||
                started.lastRunOrdinal !== stoppedRun.payload.ordinal
              )
                continue;
              currentEvents = [
                ...currentEvents,
                {
                  id: EventId.make(`${input.commandId}:idle:${started.id}`),
                  type: "provider-thread.updated",
                  threadId: input.threadId,
                  runId: stoppedRun.payload.id,
                  driver: started.driver,
                  providerInstanceId: stoppedRun.payload.providerInstanceId,
                  occurredAt: stoppedRun.occurredAt,
                  payload: providerThreadStatusWrite({
                    ...started,
                    status: "idle",
                    updatedAt: stoppedRun.occurredAt,
                  }),
                },
              ];
            }
          }
          const normalized = yield* normalizeEvents(currentEvents, {
            effects: input.effects,
            admittingMessage: input.commandType === "message.dispatch",
          });
          const storedEvents = yield* eventStore.append({
            commandId: input.commandId,
            events: normalized,
          });
          // A Stop that changes nothing can still queue delegated-task stops or cancel unsettled effects.
          const sequence =
            storedEvents.at(-1)?.sequence ??
            (input.effects.length === 0 && input.cancelUnsettledEffects === undefined
              ? undefined
              : yield* eventStore.latestSequence({ threadId: input.threadId }));
          if (sequence === undefined) {
            return yield* Effect.die(
              new Error(`Command ${input.commandId} produced no orchestration events.`),
            );
          }
          yield* applyStoredEvents(storedEvents, input.effects);
          const receipt: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.acceptedAt,
            resultSequence: sequence,
            status: "accepted",
            error: null,
          };
          yield* commandReceipts.upsert(receipt);
          const cancelledEffectIds =
            input.cancelUnsettledEffects === undefined
              ? []
              : yield* effectOutbox.cancelUnsettled({
                  threadId: input.threadId,
                  ...input.cancelUnsettledEffects,
                });
          const stoppedAttemptId = input.cancelUnsettledEffects?.stoppedAttemptId;
          const interrupts =
            stoppedAttemptId === undefined
              ? 0
              : yield* interruptStartedTurn(input, stoppedAttemptId);
          return {
            receipt,
            storedEvents,
            committed: true as const,
            cancelledEffectIds,
            interrupts,
          };
        }),
        (result) =>
          Effect.gen(function* () {
            // While the provider's first write waits for storage, the transaction
            // above cannot find a turn to enqueue an interrupt for. Signal its
            // live owner only once Stop commits, without holding up the writer.
            const stopped = input.cancelUnsettledEffects?.stoppedAttemptId;
            if (result.committed && stopped !== undefined && result.interrupts === 0) {
              const interrupt = unrecordedTurns.get(stopped);
              if (interrupt) yield* Effect.forkIn(interrupt, sinkScope, { startImmediately: true });
            }
            yield* effectOutbox.signalCancellations(result.cancelledEffectIds, input.threadId);
            if (result.interrupts > 0) yield* effectOutbox.notifyAvailable(result.interrupts);
            if (result.committed) yield* publishStoredEvents(result.storedEvents);
          }),
      );
      return {
        receipt: result.receipt,
        storedEvents: result.storedEvents,
        committed: result.committed,
        cancelledEffectCount: result.cancelledEffectIds.length,
      };
    });

    const commitRejectedCommandEffect = Effect.fn(
      "orchestrationV2.EventSink.commitRejectedCommand",
    )(function* (input: Parameters<EventSinkV2Shape["commitRejectedCommand"]>[0]) {
      return yield* takeTurn(
        Effect.gen(function* () {
          const sequence = yield* eventStore.latestSequence({ threadId: input.threadId });
          const receipt: CommandReceiptStore.CommandReceiptV2 = {
            commandId: input.commandId,
            threadId: input.threadId,
            commandType: input.commandType,
            acceptedAt: input.rejectedAt,
            resultSequence: sequence,
            status: "rejected",
            error: input.error,
          };
          const inserted = yield* commandReceipts.insertIfAbsent(receipt);
          if (inserted) {
            return receipt;
          }
          const existing = yield* commandReceipts.getByCommandId(input.commandId);
          return Option.getOrElse(existing, () => receipt);
        }),
      );
    });

    const existingProjectReceipt = (commandId: CommandId) =>
      commandReceipts.getProjectByCommandId(commandId).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(`Command ${commandId} was already used by a thread command.` as const),
            onSome: Effect.succeed,
          }),
        ),
      );

    const commitProjectCommandEffect = Effect.fn("orchestrationV2.EventSink.commitProjectCommand")(
      function* (input: Parameters<EventSinkV2Shape["commitProjectCommand"]>[0]) {
        const result = yield* commitThenPublish(
          Effect.gen(function* () {
            const reserved: CommandReceiptStore.ProjectCommandReceiptV2 = {
              commandId: input.commandId,
              projectId: input.projectId,
              commandType: input.commandType,
              acceptedAt: input.acceptedAt,
              resultSequence: 0,
              status: "accepted",
              error: null,
            };
            if (!(yield* commandReceipts.insertIfAbsent(reserved))) {
              return { receipt: yield* existingProjectReceipt(input.commandId), event: undefined };
            }
            const event = yield* eventStore.appendProjectEvent(input.event);
            yield* projectStore.apply(event);
            const receipt = { ...reserved, resultSequence: event.sequence };
            yield* commandReceipts.upsert(receipt);
            return { receipt, event };
          }),
          (result) =>
            result.event === undefined ? Effect.void : eventStore.publishCommitted([result.event]),
        );
        return { receipt: result.receipt, committed: result.event !== undefined };
      },
    );

    const commitRejectedProjectCommandEffect = Effect.fn(
      "orchestrationV2.EventSink.commitRejectedProjectCommand",
    )(function* (input: Parameters<EventSinkV2Shape["commitRejectedProjectCommand"]>[0]) {
      return yield* takeTurn(
        Effect.gen(function* () {
          const receipt: CommandReceiptStore.ProjectCommandReceiptV2 = {
            commandId: input.commandId,
            projectId: input.projectId,
            commandType: input.commandType,
            acceptedAt: input.rejectedAt,
            resultSequence: yield* eventStore.latestApplicationSequence,
            status: "rejected",
            error: input.error,
          };
          return (yield* commandReceipts.insertIfAbsent(receipt))
            ? receipt
            : yield* existingProjectReceipt(input.commandId);
        }),
      );
    });

    const catchUp = (input: {
      readonly afterSequence: number;
      readonly throughSequence: number;
      readonly threadId?: ThreadId;
      readonly eventType?: OrchestrationV2DomainEvent["type"];
    }): Stream.Stream<OrchestrationV2StoredEvent, unknown> => {
      const pageSize = 256;
      // Paginate, not recursive concat: a concat chain keeps every page it has
      // read alive until the stream ends, and these streams go on to tail live.
      return Stream.paginate(input.afterSequence, (afterSequence) =>
        eventStore
          .read({
            afterSequence,
            throughSequence: input.throughSequence,
            ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
            ...(input.eventType === undefined ? {} : { eventType: input.eventType }),
            limit: pageSize,
          })
          .pipe(
            Stream.runCollect,
            Effect.map((chunk) => {
              const events = Array.from(chunk);
              const last = events.at(-1)?.sequence ?? input.throughSequence;
              return [
                events,
                events.length < pageSize || last >= input.throughSequence
                  ? Option.none<number>()
                  : Option.some(last),
              ] as const;
            }),
          ),
      );
    };

    const stream = (input?: Parameters<EventSinkV2Shape["stream"]>[0]) => {
      const afterSequence = input?.afterSequence ?? 0;
      const eventTypesSet = input?.eventTypes === undefined ? undefined : new Set(input.eventTypes);
      const matches = (stored: OrchestrationV2StoredEvent) =>
        (input?.threadId === undefined || stored.event.threadId === input.threadId) &&
        (input?.eventType === undefined || stored.event.type === input.eventType) &&
        (eventTypesSet === undefined || eventTypesSet.has(stored.event.type)) &&
        (input?.filter === undefined || input.filter(stored.event));
      const replay = (throughSequence: number) =>
        catchUp({
          afterSequence,
          throughSequence,
          ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
          ...(input?.eventType === undefined ? {} : { eventType: input.eventType }),
        }).pipe(Stream.filter(matches));
      if (input?.throughSequence !== undefined) return replay(input.throughSequence);
      return Stream.unwrap(
        Effect.gen(function* () {
          if (
            input?.threadId === undefined &&
            input?.eventType === undefined &&
            input?.eventTypes !== undefined &&
            input.bounded !== true
          ) {
            const sub = yield* subscribeEventTypes(input.eventTypes, input.filter);
            const highWater = yield* eventStore.latestSequence();
            const live = Stream.suspend(() => {
              // From here on the publisher checks the filter, right after these.
              const early = sub.early ?? [];
              sub.early = undefined;
              sub.after = Math.max(highWater, afterSequence);
              Queue.offerAllUnsafe(
                sub.queue,
                early.filter((stored) => takesEvent(sub, stored)),
              );
              return Stream.fromQueue(sub.queue);
            });
            return Stream.concat(replay(highWater), live);
          }
          let subscribe: Effect.Effect<
            PubSub.Subscription<OrchestrationV2StoredEvent>,
            never,
            Scope.Scope
          >;
          if (input?.threadId !== undefined) {
            subscribe = subscribeThread(input.threadId, input.eventType, input.eventTypes);
          } else if (input?.eventType !== undefined) {
            let pubsub = liveEventsByType.get(input.eventType);
            if (pubsub === undefined) {
              const created = yield* PubSub.unbounded<OrchestrationV2StoredEvent>();
              pubsub = liveEventsByType.get(input.eventType) ?? created;
              liveEventsByType.set(input.eventType, pubsub);
            }
            subscribe = PubSub.subscribe(pubsub);
          } else {
            subscribe = subscribeUnfilteredLive();
          }
          if (input?.bounded === true) {
            return replayAndBufferProjectedLiveEvents({
              subscribe,
              latestSequence: eventStore.latestSequence(),
              afterSequence,
              filter: matches,
              replay,
              project: projectStoredEventForWire,
            });
          }
          const subscription = yield* subscribe;
          const highWater = yield* eventStore.latestSequence();
          const live = Stream.fromSubscription(subscription).pipe(
            Stream.filter((stored) => stored.sequence > Math.max(highWater, afterSequence)),
            Stream.filter(matches),
          );
          return Stream.concat(replay(highWater), live);
        }),
      );
    };

    return EventSinkV2.of({
      setUnrecordedTurnInterrupt: (attemptId, interrupt) =>
        Effect.sync(() => {
          if (interrupt) unrecordedTurns.set(attemptId, interrupt);
          else unrecordedTurns.delete(attemptId);
        }),
      stopWaitingForStorage: Deferred.succeed(stopping, undefined).pipe(Effect.asVoid),
      mayHaveThreadLink: (threadId) =>
        Effect.sync(() =>
          threadId === undefined ? possibleLinks.size > 0 : possibleLinks.has(threadId),
        ),
      write: (input) =>
        input.prepareEvents === undefined &&
        input.appendAfterRunOrdinal === undefined &&
        input.unlessMovedRunId === undefined &&
        input.moveTurnItemToEnd === undefined
          ? writeGrouped(input)
          : writeEffect({ ...input, effects: [] }).pipe(
              Effect.mapError((cause) => toWriteError(input, cause)),
            ),
      writeWithEffects: (input) =>
        writeEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfRunCurrent: (input) =>
        writeIfRunCurrentEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfProviderThreadOwner: (input) =>
        writeIfProviderThreadOwnerEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                eventCount: input.events.length,
                ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
                cause,
              }),
          ),
        ),
      writeIfProviderThreadUnchanged: (input) =>
        writeIfProviderThreadUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      writeIfTurnItemUnchanged: (input) =>
        writeIfTurnItemUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      writeIfSubagentUnchanged: (input) =>
        writeIfSubagentUnchangedEffect(input).pipe(
          Effect.mapError(
            (cause) => new EventSinkWriteError({ eventCount: input.events.length, cause }),
          ),
        ),
      readQuietPeerMessages: (threadId) =>
        Effect.gen(function* () {
          const target = yield* readLinkThread(threadId);
          if (target === undefined || linksOf(target).length === 0) return [];
          const rows = yield* sql<{ run_id: RunId; payload_json: string }>`
            SELECT r.run_id, m.payload_json
            FROM orchestration_v2_projection_runs r
            JOIN orchestration_v2_projection_messages m
              ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
            WHERE r.thread_id = ${threadId} AND r.status = 'queued'
              AND json_extract(m.payload_json, '$.linkedPeer.quiet') = 1
            ORDER BY r.ordinal
          `;
          const entries: Array<{
            runId: RunId;
            peer: ThreadLinkPeer;
            text: string;
            senderThreadId?: ThreadId;
          }> = [];
          const senders = new Map<ThreadId, OrchestrationV2AppThread | undefined>();
          for (const row of rows) {
            // As many as one turn takes. Those of a paused link wait and do not count.
            if (entries.length === 8) break;
            const message = Option.getOrUndefined(decodeQuietPeerMessage(row.payload_json));
            if (message?.linkedPeer === undefined) continue;
            const link = linkById(target, message.linkedPeer.linkId);
            if (link === undefined || quietLinkTarget(target, link.id)) continue;
            if (message.senderThreadId === undefined) {
              if (
                message.linkedPeer.remote === true &&
                isRemoteLink(link) &&
                link.remote.state === "active"
              )
                entries.push({ runId: row.run_id, peer: message.linkedPeer, text: message.text });
              continue;
            }
            if (!link.memberIds.includes(message.senderThreadId)) continue;
            if (!senders.has(message.senderThreadId))
              senders.set(message.senderThreadId, yield* readLinkThread(message.senderThreadId));
            const sender = senders.get(message.senderThreadId);
            if (
              linkById(sender, link.id) === undefined ||
              sender === undefined ||
              exceededDispatchModeLimit(sender, target) !== undefined
            )
              continue;
            entries.push({
              runId: row.run_id,
              peer: message.linkedPeer,
              text: message.text,
              senderThreadId: message.senderThreadId,
            });
          }
          return entries;
        }).pipe(Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 0, cause }))),
      acknowledgeThreadLink: (input) =>
        commitThenPublish(
          Effect.gen(function* () {
            const thread = yield* readLinkThread(input.threadId);
            if (thread === undefined) return [];
            const occurredAt = yield* DateTime.now;
            // A message can be sent once more, and what was told with it may differ then.
            const key = `link-prompt:${input.messageId}:${NodeCrypto.randomUUID()}`;
            let next = thread;
            if (
              next.linkedEditNote !== undefined &&
              next.linkedEditNote.editId === input.linkedEditNoteId
            ) {
              const { linkedEditNote: _, ...rest } = next;
              next = rest;
            }
            const acknowledgedReceipts: Array<{
              readonly linkId: CommandId;
              readonly key: string;
            }> = [];
            for (const receipt of input.receipts ?? []) {
              const link = linkById(next, receipt.linkId);
              if (link === undefined || link.awarenessReceipt === receipt.key) continue;
              acknowledgedReceipts.push(receipt);
              next = withLink(next, { ...link, awarenessReceipt: receipt.key });
            }
            // Save the provisional receipt in the same event that takes the note.
            if (input.steer && next !== thread) {
              const note = thread.linkedEditNote;
              const prior = (thread.linkedSteerNotes ?? []).filter(
                (entry) => entry.steerId !== input.steer!.steerId,
              );
              let unread = prior;
              if (prior.length > 0) {
                const runIds = [...new Set(prior.map((entry) => entry.runId))];
                const completed = yield* sql<{
                  readonly run_id: string | null;
                  readonly message_id: string | null;
                }>`
                  SELECT run_id, json_extract(payload_json, '$.messageId') AS message_id
                  FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${input.threadId}
                    AND run_id IN ${sql.in(runIds)}
                    AND type = 'user_message'
                    AND status = 'completed'
                `;
                const read = new Set(
                  completed
                    .filter((row) => row.run_id !== null && row.message_id !== null)
                    .map((row) => `${row.run_id}\0${row.message_id}`),
                );
                unread = prior.filter((entry) => !read.has(`${entry.runId}\0${entry.steerId}`));
              }
              // Only completed steers can be discarded. Two pending steers can be read independently.
              const combined = [
                ...unread,
                {
                  ...input.steer,
                  receipts: acknowledgedReceipts,
                  ...(note && note.editId === input.linkedEditNoteId
                    ? { linkedEditNote: note }
                    : {}),
                },
              ];
              next = { ...next, linkedSteerNotes: combined };
            }
            const events: OrchestrationV2DomainEvent[] =
              next === thread ? [] : [threadLinkEvent(key, next, occurredAt)];
            if (input.quietRunIds?.length)
              events.push(
                ...(yield* cancelFormerPeerRuns(key, thread, occurredAt, {
                  consumed: input.quietRunIds,
                })),
              );
            if (events.length === 0) return [];
            const stored = yield* eventStore.append({ events });
            yield* applyStoredEvents(stored);
            return stored;
          }),
          publishStoredEvents,
        ).pipe(
          Effect.asVoid,
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 1, cause })),
        ),
      returnThreadLink: (input) =>
        commitThenPublish(
          Effect.gen(function* () {
            const thread = yield* readLinkThread(input.threadId);
            if (thread === undefined || thread.deletedAt !== null) return [];
            const occurredAt = yield* DateTime.now;
            // Each attempt can give back the same message's notes, just as it can take them.
            const key = `${input.messageId}:${NodeCrypto.randomUUID()}`;
            let next = thread;
            if (input.settleSteer !== undefined) {
              const { linkedSteerNotes = [], ...rest } = thread;
              const left = linkedSteerNotes.filter((note) => note.steerId !== input.settleSteer);
              if (left.length === linkedSteerNotes.length) return [];
              next = left.length ? { ...rest, linkedSteerNotes: left } : rest;
            }
            // The files changed even if the link ended or another edit arrived meanwhile.
            if (input.linkedEditNote !== undefined) {
              const note = mergeLinkedEdits(next.linkedEditNote, input.linkedEditNote);
              if (note !== next.linkedEditNote) next = { ...next, linkedEditNote: note };
            }
            for (const receipt of input.receipts ?? []) {
              const link = linkById(next, receipt.linkId);
              if (link === undefined || link.awarenessReceipt !== receipt.key) continue;
              const { awarenessReceipt: _, ...untold } = link;
              next = withLink(next, untold);
            }
            const events: OrchestrationV2DomainEvent[] = [
              ...(next === thread
                ? []
                : [threadLinkEvent(`link-returned:${key}`, next, occurredAt)]),
              ...(input.quietRunIds?.length
                ? yield* holdPeerRunsAgain(key, thread, occurredAt, input.quietRunIds)
                : []),
            ];
            if (events.length === 0) return [];
            const stored = yield* eventStore.append({ events });
            yield* applyStoredEvents(stored);
            return stored;
          }),
          publishStoredEvents,
        ).pipe(
          Effect.asVoid,
          Effect.mapError((cause) => new EventSinkWriteError({ eventCount: 1, cause })),
        ),
      commandThreadLink: (input) =>
        Effect.gen(function* () {
          const commandType = `thread-link.${input.action}`;
          const { receipt } = yield* commitCommandEffect({
            commandId: input.commandId,
            threadId: input.threadId,
            commandType,
            acceptedAt: yield* DateTime.now,
            events: [],
            effects: [],
            linkCommand: input,
          });
          if (receipt.commandType !== commandType || receipt.threadId !== input.threadId)
            return yield* new ThreadLinkError({
              message: "This command ID belongs to another operation.",
            });
        }).pipe(
          Effect.mapError((cause) =>
            isThreadLinkError(cause)
              ? cause
              : new ThreadLinkError({ message: "Could not update the link." }),
          ),
        ),
      readLinkThread: (threadId) =>
        readLinkThread(threadId).pipe(Effect.orElseSucceed(() => undefined)),
      // Every chat that may hold a link is known here, so no read of all chats to find them.
      remoteLinkThreads: Effect.suspend(() =>
        possibleLinks.size === 0
          ? Effect.succeed([])
          : sql<{ threadId: ThreadId; linkId: string }>`
        SELECT t.thread_id AS "threadId", json_extract(l.value, '$.id') AS "linkId"
        FROM orchestration_v2_projection_threads t, json_each(t.payload_json, '$.threadLinks') l
        WHERE ${sql.in("t.thread_id", [...possibleLinks])}
          AND json_type(t.payload_json, '$.threadLinks') = 'array'
          AND json_type(l.value, '$.remote') = 'object'
      `.pipe(Effect.orDie),
      ),
      changeRemoteLink: (input) =>
        commitThenPublish(
          Effect.gen(function* () {
            const thread = yield* readLinkThread(input.threadId);
            if (thread === undefined) return { thread: undefined, stored: [] };
            const seen = yield* sql<{ seen: number }>`
              SELECT 1 AS seen FROM orchestration_events
              WHERE event_id = ${`link:${input.key}:${input.threadId}`}
            `;
            if (seen.length > 0) return { thread, stored: [] };
            const now = yield* DateTime.now;
            const change = yield* input.change(thread, now);
            if (change === undefined) return { thread, stored: [] };
            if (linksOf(change.thread).length > 0) possibleLinks.add(thread.id);
            const events: OrchestrationV2DomainEvent[] = [
              threadLinkEvent(input.key, change.thread, now),
              ...(change.cancelQueuedOf === undefined
                ? []
                : yield* cancelFormerPeerRuns(input.key, thread, now, {
                    linkIds: [change.cancelQueuedOf],
                  })),
              ...(change.notices ?? []).map((message, index) =>
                remoteLinkNotice(`${input.key}:${index}`, thread, message, now),
              ),
              ...(change.items ?? []),
            ];
            const normalized = yield* normalizeEvents(events);
            const stored = yield* eventStore.append({ events: normalized });
            yield* applyStoredEvents(stored);
            return { thread: change.thread, stored };
          }),
          ({ stored }) => publishStoredEvents(stored),
        ).pipe(
          Effect.map(({ thread }) => thread),
          Effect.mapError((cause) =>
            isThreadLinkError(cause)
              ? cause
              : new ThreadLinkError({ message: "Could not update the link." }),
          ),
        ),
      commitCommand: (input) =>
        commitCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: input.events.length,
                cause,
              }),
          ),
        ),
      commitRejectedCommand: (input) =>
        commitRejectedCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({
                commandId: input.commandId,
                eventCount: 0,
                cause,
              }),
          ),
        ),
      commitProjectCommand: (input) =>
        commitProjectCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({ commandId: input.commandId, eventCount: 1, cause }),
          ),
        ),
      commitRejectedProjectCommand: (input) =>
        commitRejectedProjectCommandEffect(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkWriteError({ commandId: input.commandId, eventCount: 0, cause }),
          ),
        ),
      stream: (input) =>
        stream(input).pipe(
          Stream.mapError(
            (cause) =>
              new EventSinkStreamError({
                ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                ...(input?.afterSequence === undefined
                  ? {}
                  : { afterSequence: input.afterSequence }),
                cause,
              }),
          ),
        ),
      latestSequence: (input) =>
        eventStore.latestSequence(input).pipe(
          Effect.mapError(
            (cause) =>
              new EventSinkStreamError({
                ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
                cause,
              }),
          ),
        ),
      readByCommandId: (input) =>
        eventStore.readByCommandId(input).pipe(
          Stream.mapError(
            (cause) =>
              new EventSinkStreamError({
                cause,
              }),
          ),
        ),
    } satisfies EventSinkV2Shape);
  }),
);

/**
 * Event sink layer for application compositions that already own the
 * persistence services. Keeping the outbox instance shared with the worker is
 * important because enqueue notifications are in-memory wakeups backed by the
 * durable SQL queue.
 */
export const layerFromStores = layerBase;

export const layer: Layer.Layer<
  EventSinkV2,
  never,
  EventStore.EventStoreV2 | ProjectionStore.ProjectionStoreV2 | SqlClient.SqlClient
> = layerBase.pipe(
  Layer.provide(
    Layer.mergeAll(
      CommandReceiptStore.layer,
      EffectOutbox.layer,
      ProjectStore.layer,
      TurnItemPositionStore.layer,
    ),
  ),
);
