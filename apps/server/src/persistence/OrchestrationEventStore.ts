/**
 * Historical name for the shared application event store.
 *
 * Owns durable append/replay access for project events and V2 agent-thread
 * events under one global sequence. It does not reduce events into read models
 * or apply command validation rules.
 *
 * Uses Effect `Context.Service` for dependency injection and exposes typed
 * persistence/decode errors for event append and replay operations.
 *
 * @module OrchestrationEventStore
 */
import {
  ApplicationEventMetadata,
  ApplicationProjectEvent,
  type ApplicationStoredEvent,
  CommandId,
  EventId,
  IsoDateTime,
  isKnownOrchestrationV2EventType,
  NonNegativeInt,
  OrchestrationV2DomainEvent,
  OrchestrationV2DomainEventJson,
  OrchestrationV2StoredEvent,
  ProjectId,
  type RunId,
  StoredProjectIcon,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { rememberEncodedPayload } from "./encodedEventPayload.ts";
import { replayAndBufferProjectedLiveEvents } from "../orchestration-v2/LiveStreamBudget.ts";
import type { ShellApplicationEvent } from "../orchestration-v2/ShellStream.ts";

import {
  toPersistenceDecodeError,
  toPersistenceSqlError,
  type OrchestrationEventStoreError,
} from "./Errors.ts";

/** A project event before the store assigns its sequence. */
export type UnsequencedProjectEvent = ApplicationProjectEvent extends infer Event
  ? Event extends ApplicationProjectEvent
    ? Omit<Event, "sequence">
    : never
  : never;

interface AgentAppend {
  readonly commandId?: CommandId;
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
}

/** OrchestrationEventStore - Service tag for the shared application event log. */
export class OrchestrationEventStore extends Context.Service<
  OrchestrationEventStore,
  {
    /** Append one project event to the shared application log. */
    readonly appendProjectEvent: (
      event: UnsequencedProjectEvent,
    ) => Effect.Effect<ApplicationProjectEvent, OrchestrationEventStoreError>;

    /** Append V2 agent events to the same globally ordered application log. */
    readonly appendAgentEvents: NodeSqliteClient.WithDirect<
      (
        input: AgentAppend,
      ) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, OrchestrationEventStoreError>,
      (
        db: NodeSqliteClient.DirectSql,
        input: AgentAppend,
      ) => ReadonlyArray<OrchestrationV2StoredEvent>
    >;

    /**
     * Read only V2 thread events from the application log.
     *
     * Reads in fixed-size sequence pages until the filtered range is exhausted;
     * `limit` caps raw rows across pages, including skipped unknown types.
     *
     * A row whose `event_type` this build does not know fails the read unless
     * `skipUnknownEventTypes` is set, which logs and drops it instead. Only
     * client thread replay opts in; anything that builds server state stays strict.
     */
    readonly readAgentEvents: (input?: {
      readonly afterSequence?: number;
      readonly throughSequence?: number;
      readonly threadId?: ThreadId;
      readonly commandId?: CommandId;
      readonly eventType?: OrchestrationV2DomainEvent["type"];
      readonly limit?: number;
      readonly skipUnknownEventTypes?: boolean;
    }) => Stream.Stream<OrchestrationV2StoredEvent, OrchestrationEventStoreError>;

    /**
     * Measure one thread's replay. Above maxEvents, report maxEvents + 1
     * and leave both payload-dependent fields null without visiting table rows.
     */
    readonly getAgentReplayStats: (input: {
      readonly threadId: ThreadId;
      readonly afterSequence: number;
      readonly throughSequence: number;
      readonly maxEvents: number;
    }) => Effect.Effect<
      {
        readonly eventCount: number;
        /** UTF-8 bytes in persisted payload JSON before decoding or wire projection. */
        readonly rawPayloadBytes: number | null;
        readonly hasCreateEvent: boolean | null;
      },
      OrchestrationEventStoreError
    >;

    /**
     * Measure the retained application-event range `(afterSequence, throughSequence]`
     * without loading or decoding its payloads.
     */
    readonly getReplayStats: (input: {
      readonly afterSequence: number;
      readonly throughSequence: number;
    }) => Effect.Effect<
      {
        readonly eventCount: number;
        /** UTF-8 bytes in persisted payload JSON before decoding or wire projection. */
        readonly rawPayloadBytes: number;
      },
      OrchestrationEventStoreError
    >;

    readonly latestAgentSequence: (
      threadId?: ThreadId,
    ) => Effect.Effect<number, OrchestrationEventStoreError>;

    /** The latest matching event after the cursor, treating corrupt metadata as a possible match. */
    readonly latestRunEventAfter: (input: {
      readonly threadId: ThreadId;
      readonly runIds: ReadonlyArray<RunId>;
      readonly afterSequence: number;
    }) => Effect.Effect<number, OrchestrationEventStoreError>;

    readonly latestApplicationSequence: Effect.Effect<number, OrchestrationEventStoreError>;

    /**
     * Read the finite retained application-event range `(afterSequence, throughSequence]`.
     *
     * A row whose `event_type` this build does not know fails the read unless
     * `skipUnknownEventTypes` is set, which logs and drops it instead. Only
     * client shell replay opts in; anything that builds server state stays strict.
     */
    readonly readApplicationEvents: (input: {
      readonly afterSequence: number;
      readonly throughSequence: number;
      readonly skipUnknownEventTypes?: boolean;
    }) => Stream.Stream<ApplicationStoredEvent, OrchestrationEventStoreError>;

    /** Find the latest known change per shell row, up to the supplied limit. */
    readonly readShellChanges: (input: {
      readonly afterSequence: number;
      readonly throughSequence: number;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<ShellApplicationEvent>, OrchestrationEventStoreError>;

    /** Publish only after the surrounding event/projection transaction commits. */
    readonly publishCommitted: (
      events: ReadonlyArray<ApplicationStoredEvent>,
    ) => Effect.Effect<void>;

    /** Race-free replay-to-live stream for project and V2 thread events. */
    readonly streamApplicationEvents: (input?: {
      readonly afterSequence?: number;
    }) => Stream.Stream<ApplicationStoredEvent, OrchestrationEventStoreError>;
    /** Project transport events before bounding replay and the live tail. */
    readonly streamProjectedApplicationEvents: <A extends { readonly sequence: number }>(input: {
      readonly afterSequence?: number;
      /** What does not pass costs nothing more: no buffer, no size. */
      readonly filter?: (event: ApplicationStoredEvent) => boolean;
      readonly project: (event: ApplicationStoredEvent) => A;
    }) => Stream.Stream<A, OrchestrationEventStoreError>;
  }
>()("t3/persistence/OrchestrationEventStore") {}

const encodeProjectIcon = Schema.encodeSync(StoredProjectIcon);
const decodeProjectEvent = Schema.decodeUnknownEffect(ApplicationProjectEvent);
const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const EventMetadataFromJsonString = Schema.fromJsonString(ApplicationEventMetadata);
const ProjectEventType = Schema.Literals([
  "project.created",
  "project.meta-updated",
  "project.deleted",
]);
const ActorKind = Schema.Literals(["client", "server", "provider"]);

const AppendProjectEventRequestSchema = Schema.Struct({
  eventId: EventId,
  streamId: ProjectId,
  type: ProjectEventType,
  causationEventId: Schema.NullOr(EventId),
  correlationId: Schema.NullOr(CommandId),
  actorKind: ActorKind,
  occurredAt: IsoDateTime,
  commandId: Schema.NullOr(CommandId),
  payloadJson: UnknownFromJsonString,
  metadataJson: EventMetadataFromJsonString,
});

const ProjectEventPersistedRowSchema = Schema.Struct({
  sequence: NonNegativeInt,
  eventId: EventId,
  type: ProjectEventType,
  aggregateKind: Schema.Literal("project"),
  aggregateId: ProjectId,
  occurredAt: IsoDateTime,
  commandId: Schema.NullOr(CommandId),
  causationEventId: Schema.NullOr(EventId),
  correlationId: Schema.NullOr(CommandId),
  payload: UnknownFromJsonString,
  metadata: EventMetadataFromJsonString,
});

const READ_PAGE_SIZE = 500;

interface ApplicationEventRow {
  readonly sequence: number;
  readonly event_id: string;
  readonly command_id: string | null;
  readonly aggregate_kind: "project" | "thread";
  readonly stream_id: string;
  readonly event_type: string;
  readonly occurred_at: string;
  readonly payload_json: string;
  readonly metadata_json: string;
  readonly application_event_version: number;
  readonly causation_event_id: string | null;
  readonly correlation_id: string | null;
}

const decodeV2EventJson = Schema.decodeUnknownEffect(OrchestrationV2DomainEventJson);
// The domain codec validates the event. Only the envelope still needs decoding.
const decodeV2StoredEventHeader = Schema.decodeUnknownEffect(
  OrchestrationV2StoredEvent.mapFields(({ event: _event, ...fields }) => fields),
);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** What a schema's exit holds; a failure throws the schema's own error. */
const orThrow = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
};
type AgentEventJson = typeof OrchestrationV2DomainEventJson.Encoded;
type AgentEventEncoder = (event: unknown) => Exit.Exit<AgentEventJson, Schema.SchemaError>;
const encodeAnyV2Event: AgentEventEncoder = Schema.encodeUnknownExit(
  OrchestrationV2DomainEventJson,
);
const v2EventEncoders = new Map<string, AgentEventEncoder>(
  OrchestrationV2DomainEventJson.members.flatMap((member) => {
    const encode: AgentEventEncoder = Schema.encodeUnknownExit(member);
    const { type } = member.fields;
    return ("literals" in type ? type.literals : [type.literal]).map(
      (literal) => [literal, encode] as const,
    );
  }),
);
/**
 * The type alone names the union's member, which costs less than letting the union compare them.
 * The union words the error, so it encodes whatever its member rejects.
 */
const encodeV2EventJson = (event: OrchestrationV2DomainEvent): AgentEventJson => {
  const encoded = v2EventEncoders.get(event.type)?.(event);
  return encoded !== undefined && Exit.isSuccess(encoded)
    ? encoded.value
    : orThrow(encodeAnyV2Event(event));
};
const decodeV2StoredEventExit = Schema.decodeUnknownExit(OrchestrationV2StoredEvent);
const decodeV2StoredEventNow = (stored: unknown) => orThrow(decodeV2StoredEventExit(stored));
const encodeUnknownJson = Schema.encodeUnknownExit(Schema.fromJsonString(Schema.Unknown));

/** Skips the schema for what plain JSON can hold; the schema reports the rest as an error. */
const encodeJson = (value: unknown): string => {
  try {
    const json: unknown = JSON.stringify(value);
    if (typeof json === "string") return json;
  } catch {
    // A provider can hand over a value such as a bigint.
  }
  return orThrow(encodeUnknownJson(value));
};

const SELECT_STORED_PROMPT = `
  SELECT 1 AS stored FROM orchestration_events
  WHERE sequence = ?
    AND json_type(payload_json, '$.promptSequence') IS NULL
    AND json_extract(payload_json, '$.prompt') = ?`;
// `sequence` is the row id, which the driver reports. With RETURNING, SQLite first copies
// every index page the insert touches, to undo it alone: that doubled the insert's cost.
const INSERT_AGENT_EVENT = `
  INSERT INTO orchestration_events (
    event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, command_id,
    causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
    application_event_version
  ) VALUES (
    ?, 'thread', ?,
    COALESCE(
      (
        SELECT MAX(stream_version) + 1 FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND stream_id = ?
      ),
      0
    ),
    ?, ?, ?, NULL, ?, ?, ?, ?, 2
  )`;

const parseJson = (json: string) => {
  if (typeof json !== "string") return decodeJson(json);
  try {
    return Effect.succeed<unknown>(JSON.parse(json));
  } catch {
    return decodeJson(json);
  }
};

function metadataForV2Event(event: OrchestrationV2DomainEvent): Record<string, unknown> {
  return {
    ...(event.runId === undefined ? {} : { runId: event.runId }),
    ...(event.nodeId === undefined ? {} : { nodeId: event.nodeId }),
    ...(event.driver === undefined ? {} : { driver: event.driver }),
    ...(event.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: event.providerInstanceId }),
    ...(event.cleanup === undefined ? {} : { cleanup: event.cleanup }),
    ...(event.rawEventId === undefined ? {} : { rawEventId: event.rawEventId }),
  };
}

const rowToV2StoredEvent = Effect.fnUntraced(function* (row: ApplicationEventRow) {
  const payload = yield* parseJson(row.payload_json);
  const metadata = yield* parseJson(row.metadata_json);
  const values =
    typeof metadata === "object" && metadata !== null ? (metadata as Record<string, unknown>) : {};
  const event = yield* decodeV2EventJson({
    id: row.event_id,
    threadId: row.stream_id,
    type: row.event_type,
    occurredAt: row.occurred_at,
    payload,
    ...(values.runId === undefined ? {} : { runId: values.runId }),
    ...(values.nodeId === undefined ? {} : { nodeId: values.nodeId }),
    ...(values.driver === undefined ? {} : { driver: values.driver }),
    ...(values.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: values.providerInstanceId }),
    ...(values.cleanup === undefined ? {} : { cleanup: values.cleanup }),
    ...(values.rawEventId === undefined ? {} : { rawEventId: values.rawEventId }),
  });
  const { sequence, commandId } = yield* decodeV2StoredEventHeader({
    sequence: row.sequence,
    commandId: row.command_id,
  });
  return { sequence, commandId, event };
});

const rowToProjectEvent = Effect.fnUntraced(function* (row: ApplicationEventRow) {
  return yield* decodeProjectEvent({
    sequence: row.sequence,
    eventId: row.event_id,
    type: row.event_type,
    aggregateKind: row.aggregate_kind,
    aggregateId: row.stream_id,
    occurredAt: row.occurred_at,
    commandId: row.command_id,
    causationEventId: row.causation_event_id,
    correlationId: row.correlation_id,
    payload: yield* parseJson(row.payload_json),
    metadata: yield* parseJson(row.metadata_json),
  });
});

function rowToApplicationStoredEvent(
  row: ApplicationEventRow,
): Effect.Effect<ApplicationStoredEvent, Schema.SchemaError> {
  return row.aggregate_kind === "project" ? rowToProjectEvent(row) : rowToV2StoredEvent(row);
}

const isKnownProjectEventType = Schema.is(ProjectEventType);
const knownThreadEventTypes = OrchestrationV2DomainEvent.members.flatMap(({ fields }) =>
  "literals" in fields.type ? fields.type.literals : [fields.type.literal],
);
type ApplicationEventHeader = Pick<
  ApplicationEventRow,
  "aggregate_kind" | "event_type" | "sequence" | "stream_id"
>;

/** Filter only unknown discriminants; known types still undergo strict payload decoding. */
const keepReplayRow = (row: ApplicationEventHeader) =>
  (
    row.aggregate_kind === "project"
      ? isKnownProjectEventType(row.event_type)
      : isKnownOrchestrationV2EventType(row.event_type)
  )
    ? Effect.succeed(true)
    : Effect.logWarning("Skipping an application event row with an unknown event type", {
        aggregateKind: row.aggregate_kind,
        sequence: row.sequence,
        eventTypeLength: row.event_type.length,
      }).pipe(Effect.as(false));

function inferActorKind(event: UnsequencedProjectEvent): typeof ActorKind.Type {
  if (event.commandId !== null && event.commandId.startsWith("provider:")) {
    return "provider";
  }
  if (event.commandId !== null && event.commandId.startsWith("server:")) {
    return "server";
  }
  if (
    event.metadata.providerTurnId !== undefined ||
    event.metadata.providerItemId !== undefined ||
    event.metadata.adapterKey !== undefined
  ) {
    return "provider";
  }
  if (event.commandId === null) {
    return "server";
  }
  return "client";
}

function toPersistenceSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): OrchestrationEventStoreError =>
    Schema.isSchemaError(cause)
      ? toPersistenceDecodeError(decodeOperation)(cause)
      : toPersistenceSqlError(sqlOperation)(cause);
}

const makeEventStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const committedEvents = yield* PubSub.unbounded<ApplicationStoredEvent>();
  let committedSubscribers = 0;
  const subscribeCommitted = () =>
    Effect.acquireRelease(
      PubSub.subscribe(committedEvents).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            committedSubscribers += 1;
          }),
        ),
      ),
      () =>
        Effect.sync(() => {
          committedSubscribers = Math.max(0, committedSubscribers - 1);
        }),
    );
  // Sequence of the latest row storing each subagent's full prompt. The INSERT re-checks it.
  const promptHints = new Map<string, number>();
  // Puts back a subagent prompt that appendAgentEvents stored once, behind `promptSequence`.
  const restoredPayloadJson = sql`CASE
    WHEN orchestration_events.event_type IN ('subagent.updated', 'turn-item.updated')
      AND json_type(orchestration_events.payload_json, '$.promptSequence') = 'integer'
    THEN json_set(
      json_remove(orchestration_events.payload_json, '$.promptSequence'),
      '$.prompt',
      (SELECT json_extract(anchor.payload_json, '$.prompt')
       FROM orchestration_events AS anchor
       WHERE anchor.sequence = json_extract(orchestration_events.payload_json, '$.promptSequence'))
    )
    ELSE orchestration_events.payload_json
  END`;

  const appendProjectEventRow = SqlSchema.findOne({
    Request: AppendProjectEventRequestSchema,
    Result: ProjectEventPersistedRowSchema,
    execute: (request) =>
      sql`
        INSERT INTO orchestration_events (
          event_id,
          aggregate_kind,
          stream_id,
          stream_version,
          event_type,
          occurred_at,
          command_id,
          causation_event_id,
          correlation_id,
          actor_kind,
          payload_json,
          metadata_json,
          application_event_version
        )
        VALUES (
          ${request.eventId},
          'project',
          ${request.streamId},
          COALESCE(
            (
              SELECT stream_version + 1
              FROM orchestration_events
              WHERE aggregate_kind = 'project'
                AND stream_id = ${request.streamId}
              ORDER BY stream_version DESC
              LIMIT 1
            ),
            0
          ),
          ${request.type},
          ${request.occurredAt},
          ${request.commandId},
          ${request.causationEventId},
          ${request.correlationId},
          ${request.actorKind},
          ${request.payloadJson},
          ${request.metadataJson},
          2
        )
        RETURNING
          sequence,
          event_id AS "eventId",
          event_type AS "type",
          aggregate_kind AS "aggregateKind",
          stream_id AS "aggregateId",
          occurred_at AS "occurredAt",
          command_id AS "commandId",
          causation_event_id AS "causationEventId",
          correlation_id AS "correlationId",
          payload_json AS "payload",
          metadata_json AS "metadata"
      `,
  });

  const appendProjectEvent: OrchestrationEventStore["Service"]["appendProjectEvent"] = (event) =>
    appendProjectEventRow({
      eventId: event.eventId,
      streamId: event.aggregateId,
      type: event.type,
      causationEventId: event.causationEventId,
      correlationId: event.correlationId,
      actorKind: inferActorKind(event),
      occurredAt: event.occurredAt,
      commandId: event.commandId,
      payloadJson:
        event.type === "project.deleted" || !event.payload.projectIcon
          ? event.payload
          : { ...event.payload, projectIcon: encodeProjectIcon(event.payload.projectIcon) },
      metadataJson: event.metadata,
    }).pipe(
      Effect.flatMap((row) => decodeProjectEvent(row)),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "OrchestrationEventStore.appendProjectEvent:insert",
          "OrchestrationEventStore.appendProjectEvent:decode",
        ),
      ),
    );

  const readApplicationRows = (input: {
    readonly afterSequence: number;
    readonly throughSequence?: number;
    readonly threadId?: ThreadId;
    readonly commandId?: CommandId;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
    readonly onlyAgentEvents?: boolean;
    readonly limit: number;
  }) =>
    sql<ApplicationEventRow>`
      SELECT
        sequence,
        event_id,
        command_id,
        aggregate_kind,
        stream_id,
        event_type,
        occurred_at,
        ${restoredPayloadJson} AS payload_json,
        metadata_json,
        application_event_version,
        causation_event_id,
        correlation_id
      FROM orchestration_events
      ${
        // The sequence range otherwise wins and a command lookup scans every
        // V2 event, which blocks the server for seconds on large histories.
        input.commandId !== undefined
          ? sql`INDEXED BY idx_orch_events_command_id`
          : input.onlyAgentEvents === true
            ? input.threadId !== undefined
              ? sql`INDEXED BY idx_orchestration_events_agent_stream_sequence`
              : sql``
            : sql`INDEXED BY idx_orchestration_events_application_high_water`
      }
      WHERE sequence > ${input.afterSequence}
        AND sequence <= ${input.throughSequence ?? Number.MAX_SAFE_INTEGER}
        AND (
          ${
            input.onlyAgentEvents === true
              ? sql`application_event_version = 2 AND aggregate_kind = 'thread'`
              : sql`aggregate_kind = 'project'
                    OR (application_event_version = 2 AND aggregate_kind = 'thread')`
          }
        )
        AND ${sql.and([
          ...(input.threadId === undefined ? [] : [sql`stream_id = ${input.threadId}`]),
          ...(input.commandId === undefined ? [] : [sql`command_id = ${input.commandId}`]),
          ...(input.eventType === undefined ? [] : [sql`event_type = ${input.eventType}`]),
        ])}
      ORDER BY sequence ASC
      LIMIT ${input.limit}
    `;

  const appendAgentEvent = (
    db: NodeSqliteClient.DirectSql,
    commandId: CommandId | null,
    event: OrchestrationV2DomainEvent,
  ): OrchestrationV2StoredEvent => {
    const encoded = encodeV2EventJson(event);
    const subagent =
      encoded.type === "subagent.updated"
        ? encoded.payload
        : encoded.type === "turn-item.updated" && encoded.payload.type === "subagent"
          ? encoded.payload
          : undefined;
    const promptKey = subagent === undefined ? undefined : `${event.type}:${subagent.id}`;
    const hint = promptKey === undefined ? undefined : promptHints.get(promptKey);
    // Progress ticks repeat an unchanged prompt, so store it once and point
    // later rows at it. Keep an empty prompt so older servers still decode
    // the row. ProjectionMaintenance never deletes these anchor rows. The
    // hint is re-checked here because its transaction may have rolled back.
    const promptSequence =
      hint !== undefined &&
      subagent !== undefined &&
      db.get(SELECT_STORED_PROMPT, hint, subagent.prompt) !== undefined
        ? hint
        : undefined;
    const payloadJson = encodeJson(encoded.payload);
    const loggedJson =
      promptSequence === undefined
        ? payloadJson
        : encodeJson({ ...encoded.payload, prompt: "", promptSequence });
    const sequence = db.run(
      INSERT_AGENT_EVENT,
      event.id,
      event.threadId,
      event.threadId,
      event.type,
      encoded.occurredAt,
      commandId,
      commandId,
      event.rawEventId === undefined ? "server" : "provider",
      loggedJson,
      encodeJson(metadataForV2Event(event)),
    ).insertedRowId;
    if (promptKey !== undefined) {
      // Delete first so Map order tracks recent use and eviction drops idle subagents.
      promptHints.delete(promptKey);
      promptHints.set(promptKey, promptSequence ?? sequence);
      if (promptHints.size > 4096) {
        const oldest = promptHints.keys().next().value;
        if (oldest !== undefined) promptHints.delete(oldest);
      }
    }
    if (
      (event.type === "turn-item.updated" ||
        event.type === "message.updated" ||
        event.type === "node.updated") &&
      Number.isInteger(sequence) &&
      sequence >= 0
    ) {
      // Streaming turn-item/message/node events have no decoding defaults and were
      // just schema-encoded above; avoid re-decoding the full event union.
      rememberEncodedPayload(event.payload, payloadJson);
      return { sequence, commandId, event };
    }
    return decodeV2StoredEventNow({ sequence, commandId, event });
  };

  const appendAgentEventsNow = (db: NodeSqliteClient.DirectSql, input: AgentAppend) =>
    input.events.map((event) => appendAgentEvent(db, input.commandId ?? null, event));

  const appendAgentEvents = NodeSqliteClient.withDirect(
    (input: AgentAppend) =>
      NodeSqliteClient.direct(
        sql,
        (db) => appendAgentEventsNow(db, input),
        toPersistenceSqlOrDecodeError(
          "OrchestrationEventStore.appendAgentEvents:insert",
          "OrchestrationEventStore.appendAgentEvents:decode",
        ),
      ),
    appendAgentEventsNow,
  );

  const readAgentEvents: OrchestrationEventStore["Service"]["readAgentEvents"] = (input) => {
    const totalLimit =
      input?.limit === undefined ? Number.MAX_SAFE_INTEGER : Math.max(0, Math.floor(input.limit));
    if (totalLimit === 0) {
      return Stream.empty;
    }
    return Stream.paginate(
      { cursor: input?.afterSequence ?? 0, remaining: totalLimit },
      ({ cursor, remaining }) => {
        const pageLimit = Math.min(remaining, READ_PAGE_SIZE);
        return readApplicationRows({
          afterSequence: cursor,
          ...(input?.throughSequence === undefined
            ? {}
            : { throughSequence: input.throughSequence }),
          ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
          ...(input?.commandId === undefined ? {} : { commandId: input.commandId }),
          ...(input?.eventType === undefined ? {} : { eventType: input.eventType }),
          onlyAgentEvents: true,
          limit: pageLimit,
        }).pipe(
          Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.readAgentEvents:query")),
          Effect.map((rows) => {
            const last = rows.at(-1);
            const nextRemaining = remaining - rows.length;
            return [
              rows,
              last === undefined ||
              rows.length < pageLimit ||
              nextRemaining <= 0 ||
              (input?.throughSequence !== undefined && last.sequence >= input.throughSequence)
                ? Option.none()
                : Option.some({ cursor: last.sequence, remaining: nextRemaining }),
            ] as const;
          }),
        );
      },
    ).pipe(
      input?.skipUnknownEventTypes === true ? Stream.filterEffect(keepReplayRow) : identity,
      Stream.mapEffect((row) =>
        rowToV2StoredEvent(row).pipe(
          Effect.mapError(
            toPersistenceDecodeError("OrchestrationEventStore.readAgentEvents:decode"),
          ),
        ),
      ),
      Stream.withSpan("OrchestrationEventStore.readAgentEvents"),
    );
  };

  const getAgentReplayStats: OrchestrationEventStore["Service"]["getAgentReplayStats"] = (input) =>
    Effect.gen(function* () {
      const maxEvents = Math.max(0, Math.floor(input.maxEvents));
      const range = sql`
        FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${input.threadId}
          AND application_event_version = 2
          AND sequence > ${input.afterSequence}
          AND sequence <= ${input.throughSequence}
      `;
      // Sequence numbers are global. A wide gap can be just one update to
      // this chat. Probe its covering index before restoring any prompt JSON.
      if (input.throughSequence - input.afterSequence > maxEvents) {
        const overflow = yield* sql`
          SELECT sequence ${range} ORDER BY sequence ASC LIMIT 1 OFFSET ${maxEvents}
        `.pipe(
          Effect.mapError(
            toPersistenceSqlError("OrchestrationEventStore.getAgentReplayStats:probe"),
          ),
        );
        if (overflow.length > 0) {
          return { eventCount: maxEvents + 1, rawPayloadBytes: null, hasCreateEvent: null };
        }
      }
      return yield* sql<{
        readonly eventCount: number;
        readonly rawPayloadBytes: number;
        readonly hasCreateEvent: number;
      }>`
        SELECT
          COUNT(*) AS "eventCount",
          COALESCE(SUM(octet_length(payload_json)), 0) AS "rawPayloadBytes",
          COALESCE(MAX(event_type = 'thread.created'), 0) AS "hasCreateEvent"
        FROM (
          SELECT ${restoredPayloadJson} AS payload_json, event_type
          ${range}
          ORDER BY sequence ASC
          LIMIT ${maxEvents + 1}
        )
      `.pipe(
        Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.getAgentReplayStats:query")),
        Effect.map((rows) => ({
          eventCount: rows[0]?.eventCount ?? 0,
          rawPayloadBytes: rows[0]?.rawPayloadBytes ?? 0,
          hasCreateEvent: (rows[0]?.hasCreateEvent ?? 0) !== 0,
        })),
      );
    }).pipe(NodeSqliteClient.readOnly);

  const getReplayStats: OrchestrationEventStore["Service"]["getReplayStats"] = (input) =>
    sql<{ readonly eventCount: number; readonly rawPayloadBytes: number }>`
      SELECT
        COUNT(*) AS "eventCount",
        COALESCE(SUM(octet_length(${restoredPayloadJson})), 0) AS "rawPayloadBytes"
      FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
      WHERE sequence > ${input.afterSequence}
        AND sequence <= ${input.throughSequence}
        AND (
          aggregate_kind = 'project'
          OR (application_event_version = 2 AND aggregate_kind = 'thread')
        )
    `.pipe(
      Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.getReplayStats:query")),
      Effect.map((rows) => ({
        eventCount: rows[0]?.eventCount ?? 0,
        rawPayloadBytes: rows[0]?.rawPayloadBytes ?? 0,
      })),
    );

  const latestAgentSequence: OrchestrationEventStore["Service"]["latestAgentSequence"] = (
    threadId,
  ) =>
    sql<{ readonly sequence: number | null }>`
      SELECT MAX(sequence) AS sequence
      FROM orchestration_events
      ${
        threadId === undefined
          ? // The planner can otherwise pick the covering stream index and scan every agent event.
            sql`INDEXED BY idx_orchestration_events_application_sequence`
          : sql`INDEXED BY idx_orchestration_events_agent_stream_sequence`
      }
      WHERE application_event_version = 2
        AND aggregate_kind = 'thread'
        ${threadId === undefined ? sql`` : sql`AND stream_id = ${threadId}`}
    `.pipe(
      Effect.map((rows) => rows[0]?.sequence ?? 0),
      Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.latestAgentSequence:query")),
    );

  const latestRunEventAfter: OrchestrationEventStore["Service"]["latestRunEventAfter"] = (input) =>
    input.runIds.length === 0
      ? Effect.succeed(0)
      : sql<{ readonly sequence: number | null }>`
          SELECT MAX(sequence) AS sequence
          FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
          WHERE application_event_version = 2
            AND aggregate_kind = 'thread'
            AND stream_id = ${input.threadId}
            AND sequence > ${input.afterSequence}
            -- A corrupt row may belong to an inherited run. Refresh the snapshot in that case.
            AND CASE WHEN json_valid(metadata_json) THEN
              json_extract(metadata_json, '$.runId') IN (
                SELECT value FROM json_each(${JSON.stringify(input.runIds)})
              )
            ELSE 1 END
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.map((rows) => rows[0]?.sequence ?? 0),
          Effect.mapError(
            toPersistenceSqlError("OrchestrationEventStore.latestRunEventAfter:query"),
          ),
        );

  // The OR planner otherwise scans every V2 event instead of seeking the final sequence.
  const latestApplicationSequence = sql<{ readonly sequence: number | null }>`
    SELECT MAX(sequence) AS sequence
    FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
    WHERE aggregate_kind = 'project'
      OR (application_event_version = 2 AND aggregate_kind = 'thread')
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0]?.sequence ?? 0),
    Effect.mapError(
      toPersistenceSqlError("OrchestrationEventStore.latestApplicationSequence:query"),
    ),
  );

  // Advance over raw rows so even a full page of unknown types cannot end replay early.
  const catchUpApplicationEvents = (input: {
    readonly afterSequence: number;
    readonly throughSequence: number;
    readonly skipUnknownEventTypes?: boolean;
  }): Stream.Stream<ApplicationStoredEvent, OrchestrationEventStoreError> =>
    Stream.paginate(input.afterSequence, (afterSequence) =>
      readApplicationRows({
        afterSequence,
        throughSequence: input.throughSequence,
        limit: READ_PAGE_SIZE,
      }).pipe(
        Effect.mapError(
          toPersistenceSqlError("OrchestrationEventStore.readApplicationEvents:query"),
        ),
        Effect.map((rows) => {
          const last = rows.at(-1);
          return [
            rows,
            last === undefined ||
            rows.length < READ_PAGE_SIZE ||
            last.sequence >= input.throughSequence
              ? Option.none()
              : Option.some(last.sequence),
          ] as const;
        }),
      ),
    ).pipe(
      input.skipUnknownEventTypes === true ? Stream.filterEffect(keepReplayRow) : identity,
      Stream.mapEffect((row) =>
        rowToApplicationStoredEvent(row).pipe(
          Effect.mapError(
            toPersistenceDecodeError("OrchestrationEventStore.readApplicationEvents:decode"),
          ),
        ),
      ),
      Stream.withSpan("OrchestrationEventStore.readApplicationEvents"),
    );

  const readShellChanges: OrchestrationEventStore["Service"]["readShellChanges"] = (input) =>
    sql<ApplicationEventHeader>`
      -- With one MAX, SQLite returns event_type from the same unique sequence.
      SELECT MAX(sequence) AS sequence, aggregate_kind, stream_id, event_type
      FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
      WHERE sequence > ${input.afterSequence}
        AND sequence <= ${input.throughSequence}
        AND (
          aggregate_kind = 'project'
          OR (application_event_version = 2 AND aggregate_kind = 'thread')
        )
        AND (
          (aggregate_kind = 'project' AND event_type IN ${sql.in(ProjectEventType.literals)})
          OR (aggregate_kind = 'thread' AND event_type IN ${sql.in(knownThreadEventTypes)})
        )
      GROUP BY aggregate_kind, stream_id
      ORDER BY sequence ASC
      LIMIT ${input.limit}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.readShellChanges:query")),
      Effect.map((rows) =>
        rows.flatMap((row): ReadonlyArray<ShellApplicationEvent> => {
          if (row.aggregate_kind === "thread") {
            return [{ sequence: row.sequence, event: { threadId: ThreadId.make(row.stream_id) } }];
          }
          return isKnownProjectEventType(row.event_type)
            ? [
                {
                  sequence: row.sequence,
                  aggregateKind: "project",
                  aggregateId: ProjectId.make(row.stream_id),
                  type: row.event_type,
                },
              ]
            : [];
        }),
      ),
    );

  const streamProjectedApplicationEvents: OrchestrationEventStore["Service"]["streamProjectedApplicationEvents"] =
    (input) =>
      replayAndBufferProjectedLiveEvents({
        subscribe: subscribeCommitted(),
        latestSequence: latestApplicationSequence,
        afterSequence: input.afterSequence ?? 0,
        project: input.project,
        ...(input.filter === undefined ? {} : { filter: input.filter }),
        replay: (throughSequence) =>
          catchUpApplicationEvents({
            afterSequence: input.afterSequence ?? 0,
            throughSequence,
          }).pipe(Stream.filter(input.filter ?? (() => true))),
      }).pipe(
        Stream.catchTag("LiveStreamBufferError", (cause) =>
          Stream.fail(
            toPersistenceSqlError("OrchestrationEventStore.streamApplicationEvents:buffer")(cause),
          ),
        ),
      );

  const streamApplicationEvents: OrchestrationEventStore["Service"]["streamApplicationEvents"] = (
    input,
  ) => streamProjectedApplicationEvents({ ...input, project: (event) => event });

  return {
    appendProjectEvent,
    appendAgentEvents,
    readAgentEvents,
    getAgentReplayStats,
    getReplayStats,
    latestAgentSequence,
    latestRunEventAfter,
    latestApplicationSequence,
    readApplicationEvents: catchUpApplicationEvents,
    readShellChanges,
    publishCommitted: (events) =>
      committedSubscribers === 0 || events.length === 0
        ? Effect.void
        : PubSub.publishAll(committedEvents, events).pipe(Effect.asVoid),
    streamApplicationEvents,
    streamProjectedApplicationEvents,
  } satisfies OrchestrationEventStore["Service"];
});

export const layer = Layer.effect(OrchestrationEventStore, makeEventStore);
