import {
  OrchestrationV2TurnItemJson,
  type OrchestrationV2ProjectedTurnItem,
  OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2TurnItem,
  OrchestrationV2TurnItemStatus,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import {
  formatSubagentDisplayTitle,
  subagentOutcome,
} from "@t3tools/client-runtime/state/subagent-display";
import { searchableMessageSegments, searchablePlanSegments } from "@t3tools/shared/threadFindText";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cache from "effect/Cache";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as SqlError from "effect/sql/SqlError";
import * as SqlClient from "effect/sql/SqlClient";
import {
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
  type ProjectionStoreV2Error,
} from "./ProjectionStore.ts";

/**
 * The items with text a search can find, and the question cards that show answers. Subagents'
 * cards count only for a client that asks for them.
 */
export const SEARCHED_ITEM_TYPES = [
  "user_message",
  "assistant_message",
  "proposed_plan",
  "user_input_request",
  "subagent",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

interface FindRow {
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
}
/**
 * One message or subagent's card of a searched chat, kept between searches. Its text is worked
 * out when needed.
 */
interface FindItem {
  readonly type: OrchestrationV2TurnItem["type"];
  readonly entryId: string;
  readonly runId: OrchestrationV2TurnItem["runId"];
  /** The stored item, until its text was worked out. */
  payload: string | undefined;
  /** What the message shows. */
  segments: readonly string[] | undefined;
}
/** What a search needs of one chat, as of one event. */
interface ChatTexts {
  readonly sequence: number;
  readonly sourceThreadIds: readonly ThreadId[];
  readonly items: ReadonlyMap<string, FindItem>;
  /** The messages the chat shows, in order. */
  readonly messages: readonly FindItem[];
  /** The counts of the last queries, so stepping through matches counts nothing again. */
  readonly counts: Map<string, readonly FindDocument[]>;
}
interface FindDocument {
  readonly entryId: string;
  readonly runId: OrchestrationV2TurnItem["runId"];
  readonly count: number;
}
class TextKey extends Data.Class<{
  text: string;
  role: "user" | "assistant" | "plan";
  streaming: boolean;
  hasContext: boolean;
  cwd: string | undefined;
  skills: NonNullable<OrchestrationV2SearchThreadInput["skills"]>;
}> {}

/** The fields of a stored item that decide what it shows. */
const StoredText = Schema.Struct({
  text: Schema.optional(Schema.String),
  markdown: Schema.optional(Schema.String),
  streaming: Schema.optional(Schema.Boolean),
  context: Schema.optional(Schema.Unknown),
});

/** The fields of a subagent's stored item that decide what its card says. */
const StoredSubagent = Schema.Struct({
  title: Schema.NullOr(Schema.String),
  status: OrchestrationV2TurnItemStatus,
  progress: Schema.optional(Schema.String),
  result: Schema.NullOr(Schema.String),
});

/** The name on a subagent's card and what came of it, in the card's own words. */
function subagentSegments(item: typeof StoredSubagent.Type): readonly string[] {
  const outcome = subagentOutcome(item);
  return [
    formatSubagentDisplayTitle(item.title ?? "Subagent"),
    ...(outcome === null ? [] : [outcome]),
  ];
}

function textKey(
  type: OrchestrationV2TurnItem["type"],
  item: typeof StoredText.Type,
  cwd: string | undefined,
  skills: TextKey["skills"],
) {
  return new TextKey({
    text: (type === "proposed_plan" ? item.markdown : item.text) ?? "",
    role: type === "proposed_plan" ? "plan" : type === "user_message" ? "user" : "assistant",
    streaming: type === "assistant_message" && item.streaming === true,
    hasContext: type === "user_message" && item.context !== undefined,
    cwd,
    skills,
  });
}

function parseText(key: TextKey): readonly string[] {
  return key.role === "plan"
    ? searchablePlanSegments(key.text, key.cwd)
    : (searchableMessageSegments(
        {
          role: key.role,
          text: key.text,
          streaming: key.streaming,
          context: key.hasContext ? { version: 1, records: [] } : undefined,
        },
        key.cwd,
        key.skills,
      ) ?? []);
}

type FoundItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "user_message" | "assistant_message" | "proposed_plan" | "subagent" }
>;

function searchableItems(items: readonly OrchestrationV2ProjectedTurnItem[], subagents: boolean) {
  const foldedAnswers = new Set(
    items.flatMap(({ item }) =>
      item.type === "user_input_request" && item.questionAnswer
        ? [`async-answer:${item.questionAnswer.requestId}`]
        : [],
    ),
  );
  return items
    .map(({ item }) => item)
    .filter(
      (item): item is FoundItem =>
        item.type === "assistant_message" ||
        item.type === "proposed_plan" ||
        (item.type === "subagent" && subagents) ||
        (item.type === "user_message" && !foldedAnswers.has(item.messageId)),
    );
}

function countSegments(segments: readonly string[], query: string) {
  return segments.reduce((sum, text) => sum + countThreadSearchOccurrences(text, query), 0);
}

function selectMatch(
  documents: readonly FindDocument[],
  input: Pick<OrchestrationV2SearchThreadInput, "index" | "start" | "offset">,
) {
  const totalMatches = documents.reduce((sum, doc) => sum + doc.count, 0);
  let requestedIndex = input.index ?? 0;
  if (input.index === undefined && input.start) {
    const startIndex = documents.findIndex((doc) => doc.entryId === input.start?.entryId);
    if (startIndex >= 0) {
      requestedIndex =
        documents.slice(0, startIndex).reduce((sum, doc) => sum + doc.count, 0) +
        Math.min(input.start.occurrence, documents[startIndex]!.count);
      if (requestedIndex >= totalMatches) requestedIndex = 0;
    }
  }
  const activeIndex =
    input.index === undefined && totalMatches > 0
      ? (((requestedIndex + (input.offset ?? 0)) % totalMatches) + totalMatches) % totalMatches
      : Math.min(requestedIndex, Math.max(0, totalMatches - 1));
  let occurrence = activeIndex;
  for (const document of documents) {
    if (occurrence < document.count) return { totalMatches, activeIndex, document, occurrence };
    occurrence -= document.count;
  }
  return { totalMatches, activeIndex, document: null, occurrence: 0 };
}

/** The memory projection uses the same match ordering as SQLite. */
export function findProjectedThreadItems(
  items: readonly OrchestrationV2ProjectedTurnItem[],
  input: OrchestrationV2SearchThreadInput,
  snapshotSequence: number,
  cwd?: string,
): OrchestrationV2SearchThreadResult {
  const docs = searchableItems(items, input.subagents === true).map((item): FindDocument => ({
    entryId: item.type === "proposed_plan" || item.type === "subagent" ? item.id : item.messageId,
    runId: item.runId,
    count: countSegments(
      item.type === "subagent"
        ? subagentSegments(item)
        : parseText(textKey(item.type, item, cwd, input.skills ?? [])),
      input.query,
    ),
  }));
  return resultForSelection(selectMatch(docs, input), docs, snapshotSequence);
}

function resultForSelection(
  selected: ReturnType<typeof selectMatch>,
  documents: readonly FindDocument[],
  snapshotSequence: number,
): OrchestrationV2SearchThreadResult {
  let startIndex = 0;
  const entries = documents.flatMap(({ entryId, runId, count }) => {
    const entry = { entryId, runId, count, startIndex };
    startIndex += count;
    return count > 0 ? [entry] : [];
  });
  const selectedEntry = entries.findIndex((entry) => entry.entryId === selected.document?.entryId);
  const navigation =
    entries.length <= 17
      ? entries
      : Array.from(
          { length: 17 },
          (_, i) => entries[(selectedEntry + i - 8 + entries.length) % entries.length]!,
        );
  return {
    snapshotSequence,
    totalMatches: selected.totalMatches,
    activeIndex: selected.activeIndex,
    navigation,
    match:
      selected.document === null
        ? null
        : {
            entryId: selected.document.entryId,
            runId: selected.document.runId,
            occurrence: selected.occurrence,
          },
  };
}

/** A chat's texts stay in memory this long after its last search. */
const TEXTS_KEPT = "1 minute";
/** The texts of all kept chats together. One chat with more is read again for each search. */
const MAX_KEPT_CHARACTERS = 32 * 1024 * 1024;
const MAX_KEPT_COUNTS = 8;
/** Long enough to be worth a turn of the event loop, short enough that no chat notices. */
const WORK_SLICE_MS = 4;

const itemKey = (threadId: string, itemId: string) => `${threadId}\n${itemId}`;

const charactersOf = (chat: ChatTexts) => {
  let characters = 0;
  for (const { payload, segments } of chat.items.values()) {
    characters += payload?.length ?? 0;
    if (segments !== undefined) for (const segment of segments) characters += segment.length;
  }
  return characters;
};

/**
 * Finds text in one chat, including inherited fork rows, without reading tool bodies.
 *
 * The first search reads every message of the chat and works out what it shows, which takes
 * seconds in a chat of thousands of messages. That is kept, so the next letter typed only counts,
 * and a search while an agent writes reads the messages that changed.
 */
export const makeThreadFind = Effect.fn("makeThreadFind")(function* (
  readIndex: (
    threadId: ThreadId,
    options: {
      /** The chat shows what it was forked from as well. */
      readonly inherited: boolean;
      readonly types: ReadonlyArray<(typeof SEARCHED_ITEM_TYPES)[number]>;
    },
  ) => Effect.Effect<readonly FindRow[], SqlError.SqlError | ProjectionStoreV2Error>,
) {
  const sql = yield* SqlClient.SqlClient;
  const encodeChatKey = Schema.encodeEffect(
    Schema.fromJsonString(
      Schema.Struct({
        threadId: ThreadId,
        cwd: Schema.optional(Schema.String),
        skills: OrchestrationV2SearchThreadInput.fields.skills,
        subagents: Schema.Boolean,
      }),
    ),
  );
  const encodeThreadIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(ThreadId)));
  const encodeSources = Schema.encodeEffect(
    Schema.fromJsonString(Schema.Array(Schema.Struct({ threadId: ThreadId, id: TurnItemId }))),
  );
  const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));
  const decodeText = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredText));
  const decodeSubagent = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredSubagent));
  const isSnapshotError = Schema.is(
    Schema.Union([ProjectionStoreReadError, ProjectionStoreThreadNotFoundError]),
  );
  const load = Effect.fn("ThreadFind.load")(function* (
    threadId: ThreadId,
    rows: readonly FindRow[],
    items: Map<string, FindItem>,
  ) {
    const sources = yield* encodeSources(
      rows.map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
    );
    const stored = yield* sql<{
      thread_id: string;
      turn_item_id: string;
      run_id: string | null;
      payload_json: string;
      entry_id: string;
      item_type: OrchestrationV2TurnItem["type"];
    }>`
      SELECT item.thread_id, item.turn_item_id, item.run_id, item.payload_json,
        COALESCE(json_extract(item.payload_json, '$.messageId'), item.turn_item_id) AS entry_id,
        json_extract(item.payload_json, '$.type') AS item_type
      FROM orchestration_v2_projection_turn_items AS item
      JOIN json_each(${sources}) AS wanted
        ON item.thread_id = json_extract(wanted.value, '$.threadId')
          AND item.turn_item_id = json_extract(wanted.value, '$.id')
    `;
    for (const row of stored) {
      items.set(itemKey(row.thread_id, row.turn_item_id), {
        type: row.item_type,
        entryId: row.entry_id,
        runId: row.run_id === null ? null : RunId.make(row.run_id),
        payload: row.payload_json,
        segments: undefined,
      });
    }
    if (stored.length < rows.length) return yield* new ProjectionStoreReadError({ threadId });
  });
  // Messages with the same text share one parse. Small, because each entry can hold a large text.
  const parsedTexts = yield* Cache.make({
    capacity: 32,
    timeToLive: "1 minute",
    lookup: (key: TextKey) => Effect.sync(() => parseText(key)),
  });
  const chats = new Map<string, ChatTexts>();
  const forgetting = yield* FiberMap.make<string>();
  /** Keeps what this search read for the next one, and lets the longest unused chats go. */
  const keep = Effect.fnUntraced(function* (key: string, chat: ChatTexts) {
    chats.delete(key);
    chats.set(key, chat);
    let characters = 0;
    for (const [other, texts] of [...chats].toReversed()) {
      characters += charactersOf(texts);
      if (characters > MAX_KEPT_CHARACTERS) chats.delete(other);
    }
    yield* FiberMap.run(
      forgetting,
      key,
      Effect.sleep(TEXTS_KEPT).pipe(Effect.andThen(Effect.sync(() => chats.delete(key)))),
    );
  });
  const readRevision = Effect.fn("ThreadFind.readRevision")(function* (
    threadIds: readonly ThreadId[],
  ) {
    const sources = yield* encodeThreadIds(threadIds);
    const revision = yield* sql<{ sequence: number }>`
      WITH RECURSIVE source_threads(thread_id) AS (
        SELECT value FROM json_each(${sources})
        UNION
        SELECT json_extract(t.payload_json, '$.forkedFrom.threadId')
        FROM orchestration_v2_projection_threads t
        JOIN source_threads s ON s.thread_id = t.thread_id
        WHERE json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
      )
      SELECT COALESCE(MAX(sequence), 0) AS sequence FROM orchestration_events
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        AND stream_id IN (SELECT thread_id FROM source_threads)
    `;
    return revision[0]?.sequence ?? 0;
  });
  /** Items written after `chat` was read. Only `turn-item.updated` changes what a message shows. */
  const readChangedItems = Effect.fn("ThreadFind.readChangedItems")(function* (chat: ChatTexts) {
    const sources = yield* encodeThreadIds(chat.sourceThreadIds);
    const rows = yield* sql<{ thread_id: string; item_id: string }>`
      SELECT DISTINCT stream_id AS thread_id, json_extract(payload_json, '$.id') AS item_id
      FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        AND stream_id IN (SELECT value FROM json_each(${sources}))
        AND sequence > ${chat.sequence} AND event_type = 'turn-item.updated'
    `;
    return new Set(rows.map((row) => itemKey(row.thread_id, row.item_id)));
  });
  /** What the chat shows now. Reads nothing again that an earlier search already read. */
  const readChat = Effect.fn("ThreadFind.readChat")(
    function* (input: OrchestrationV2SearchThreadInput) {
      const { threadId } = input;
      const active = yield* sql<{ cwd: string | null; fork_type: string | null }>`
      SELECT COALESCE(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS cwd,
        json_extract(t.payload_json, '$.forkedFrom.type') AS fork_type
      FROM orchestration_v2_projection_threads t JOIN projection_projects p ON p.project_id = t.project_id
      WHERE t.thread_id = ${threadId} AND t.deleted_at IS NULL AND p.deleted_at IS NULL
    `;
      if (!active[0]) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
      const cwd = active[0].cwd ?? undefined;
      const subagents = input.subagents === true;
      const key = yield* encodeChatKey({ threadId, cwd, skills: input.skills ?? [], subagents });
      const known = chats.get(key);
      if (known && known.sequence === (yield* readRevision(known.sourceThreadIds)))
        return { key, cwd, chat: known };
      const candidates = yield* readIndex(threadId, {
        inherited: active[0].fork_type === "run",
        types: SEARCHED_ITEM_TYPES.filter((type) => subagents || type !== "subagent"),
      });
      const sourceThreadIds = [
        ...new Set([threadId, ...candidates.map((row) => row.sourceThreadId)]),
      ];
      const sequence = yield* readRevision(sourceThreadIds);
      const items = new Map<string, FindItem>();
      if (known) {
        const changed = yield* readChangedItems(known);
        for (const { sourceThreadId, sourceItemId } of candidates) {
          const id = itemKey(sourceThreadId, sourceItemId);
          const item = changed.has(id) ? undefined : known.items.get(id);
          if (item) items.set(id, item);
        }
      }
      const missing = candidates.filter(
        (row) => !items.has(itemKey(row.sourceThreadId, row.sourceItemId)),
      );
      for (let start = 0; start < missing.length; start += 128)
        yield* load(threadId, missing.slice(start, start + 128), items);
      // Answers rendered inside question cards must not appear as separate matches.
      const foldedAnswers = new Set<string>();
      for (const item of items.values()) {
        if (item.type !== "user_input_request" || item.payload === undefined) continue;
        const card = yield* decodeItem(item.payload);
        if (card.type === "user_input_request" && card.questionAnswer)
          foldedAnswers.add(`async-answer:${card.questionAnswer.requestId}`);
      }
      const chat: ChatTexts = {
        sequence,
        sourceThreadIds,
        items,
        messages: candidates.flatMap((row) => {
          const item = items.get(itemKey(row.sourceThreadId, row.sourceItemId))!;
          return item.type === "user_input_request" ||
            (item.type === "user_message" && foldedAnswers.has(item.entryId))
            ? []
            : [item];
        }),
        counts: new Map(),
      };
      return { key, cwd, chat };
    },
    sql.withTransaction,
    NodeSqliteClient.readOnly,
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isSnapshotError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId: input.threadId, cause }),
        ),
      ),
  );
  const searchThreadStream = (input: OrchestrationV2SearchThreadInput) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Release SQLite before decoding and parsing. Both frames describe one snapshot.
        const { key, cwd, chat } = yield* readChat(input);
        yield* keep(key, chat);
        const { messages, sequence } = chat;
        const counted = chat.counts.get(input.query);
        if (counted) {
          return Stream.succeed(resultForSelection(selectMatch(counted, input), counted, sequence));
        }
        const showing = Effect.fnUntraced(function* (item: FindItem) {
          if (item.segments !== undefined) return item.segments;
          const segments = yield* (
            item.type === "subagent"
              ? decodeSubagent(item.payload).pipe(Effect.map(subagentSegments))
              : decodeText(item.payload).pipe(
                  Effect.flatMap((text) =>
                    Cache.get(parsedTexts, textKey(item.type, text, cwd, input.skills ?? [])),
                  ),
                )
          ).pipe(
            Effect.mapError(
              (cause) => new ProjectionStoreReadError({ threadId: input.threadId, cause }),
            ),
          );
          item.segments = segments;
          item.payload = undefined;
          return segments;
        });
        const documents = new Map<FindItem, FindDocument>();
        let sliceStartedAt = performance.now();
        const count = Effect.fnUntraced(function* (message: FindItem) {
          const cached = documents.get(message);
          if (cached) return cached;
          const segments = message.segments ?? (yield* showing(message));
          const document: FindDocument = {
            entryId: message.entryId,
            runId: message.runId,
            count: countSegments(segments, input.query),
          };
          documents.set(message, document);
          if (performance.now() - sliceStartedAt > WORK_SLICE_MS) {
            yield* Effect.yieldNow;
            sliceStartedAt = performance.now();
          }
          return document;
        });
        const finish = Effect.gen(function* () {
          const ordered: Array<FindDocument> = [];
          for (const message of messages) ordered.push(yield* count(message));
          chat.counts.set(input.query, ordered);
          if (chat.counts.size > MAX_KEPT_COUNTS) {
            const oldest = chat.counts.keys().next().value;
            if (oldest !== undefined) chat.counts.delete(oldest);
          }
          return resultForSelection(selectMatch(ordered, input), ordered, sequence);
        });
        // Relative navigation needs the final counts. Initial searches can reveal an
        // identity immediately, scanning at/below the reading anchor before wrapping.
        if (input.index !== undefined || (input.offset ?? 0) !== 0)
          return Stream.fromEffect(finish);
        const anchor = Math.max(
          0,
          messages.findIndex((message) => message.entryId === input.start?.entryId),
        );
        for (let step = 0; step <= messages.length; step++) {
          const message = messages[(anchor + step) % messages.length];
          if (!message) break;
          const document = yield* count(message);
          const occurrence =
            step === 0 && document.entryId === input.start?.entryId
              ? Math.min(input.start.occurrence, document.count)
              : 0;
          if (occurrence >= document.count) continue;
          const first: OrchestrationV2SearchThreadResult = {
            complete: false,
            snapshotSequence: sequence,
            totalMatches: 1,
            activeIndex: 0,
            match: { entryId: document.entryId, runId: document.runId, occurrence },
          };
          // The remainder is pulled only after the first frame has been delivered.
          return Stream.concat(Stream.succeed(first), Stream.fromEffect(finish));
        }
        return Stream.fromEffect(finish);
      }),
    );
  return {
    searchThreadStream,
    searchThread: (input: OrchestrationV2SearchThreadInput) =>
      searchThreadStream(input).pipe(
        Stream.runCollect,
        Effect.map((results) => results[results.length - 1]!),
      ),
  };
});
