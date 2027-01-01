import {
  NodeId,
  OrchestrationV2TurnItemJson,
  type OrchestrationV2ProjectedTurnItem,
  OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2TurnItem,
  OrchestrationV2TurnItemStatus,
  RunId,
  ThreadId,
  TurnItemId,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import {
  formatSubagentDisplayTitle,
  subagentOutcome,
} from "@t3tools/client-runtime/state/subagent-display";
import { getQuestionAnswerText } from "@t3tools/client-runtime/work-log/user-input";
import { ANSWER_CHANGE_CONTEXT_KIND, readAnswerChange } from "@t3tools/shared/answerChange";
import { splitReport } from "@t3tools/shared/markdownBlocks";
import { searchableMessageSegments, searchablePlanSegments } from "@t3tools/shared/threadFindText";
import {
  countThreadSearchOccurrences,
  type ThreadSearchSegment,
} from "@t3tools/shared/threadSearch";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cache from "effect/Cache";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as SqlError from "effect/sql/SqlError";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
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

interface FindKey {
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
}

interface StoredFindItem extends FindKey {
  readonly run_id: string | null;
  readonly payload_json: string | null;
  readonly plain_text?: string | null;
  readonly entry_id: string;
  readonly item_type: OrchestrationV2TurnItem["type"];
}

export type FindRow = FindKey | StoredFindItem;

function readItem(row: StoredFindItem): FindItem {
  return {
    type: row.item_type,
    entryId: row.entry_id,
    runId: row.run_id === null ? null : RunId.make(row.run_id),
    payload: row.payload_json ?? undefined,
    text: row.plain_text ?? undefined,
    segments: undefined,
  };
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
  /** A finished message with only its text needed for display. */
  text: string | undefined;
  /** A simple message not rendered yet. Replaces its larger stored item. */
  candidate?: { readonly key: TextKey; readonly letters: string } | undefined;
  /** The displayed fields of a question card, before Markdown is parsed. */
  answer?: { readonly messageId: string; texts: readonly string[] };
  /** First segment of each page after the title cell. */
  reportStarts?: readonly number[] | undefined;
  /** What the message shows. */
  segments: readonly ThreadSearchSegment[] | undefined;
}
/** The counts of recent queries as of one event, enough to step through matches. */
interface ChatCounts {
  readonly sequence: number;
  readonly sourceThreadIds: readonly ThreadId[];
  readonly counts: Map<string, readonly FindDocument[]>;
}
interface ChatTexts extends ChatCounts {
  readonly items: ReadonlyMap<string, FindItem>;
  readonly answers: ReadonlyMap<string, FindItem>;
  /** The messages the chat shows, in order. */
  readonly messages: readonly FindItem[];
}
interface FindDocument {
  readonly entryId: string;
  readonly runId: OrchestrationV2TurnItem["runId"];
  readonly count: number;
  readonly matchesBefore?: readonly number[];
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
  subagentId: NodeId,
  title: Schema.NullOr(Schema.String),
  status: OrchestrationV2TurnItemStatus,
  prompt: Schema.String,
  progress: Schema.optional(Schema.String),
  result: Schema.NullOr(Schema.String),
});

/** The name on a subagent's card and what came of it, in the card's own words. */
function subagentSegments(
  item: typeof StoredSubagent.Type,
  openReports: ReadonlySet<NodeId> | undefined,
) {
  const title = formatSubagentDisplayTitle(item.title ?? "Subagent");
  const text = item.result || item.progress || item.prompt;
  const parts = text && openReports?.has(item.subagentId) ? splitReport(text) : [];
  const segments: ThreadSearchSegment[] = [title];
  if (!parts.length) {
    const outcome = subagentOutcome(item);
    if (outcome !== null) segments.push(outcome);
  }
  const reportStarts: number[] = [];
  // The SQLite search yields between pages of a long report, like it does between messages.
  const readPart = (index: number) => {
    if (index > 0) reportStarts.push(segments.length);
    const body = searchableMessageSegments({
      role: "assistant",
      text: parts[index]!,
      streaming: false,
    });
    if (body) for (const segment of body) segments.push(segment);
  };
  return { segments, reportStarts, parts, readPart };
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

function parseText(key: TextKey): readonly ThreadSearchSegment[] {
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

/** QuestionAnswerHistory shows each question and its answer as separate Markdown blocks. */
function cardText(answer: UserInputAttachmentAnswerPayload) {
  const questions = answer.questionTextById ?? {};
  const ids = new Set([...Object.keys(questions), ...Object.keys(answer.answers)]);
  return {
    messageId: `async-answer:${answer.requestId}`,
    texts: [...ids]
      .flatMap((id) => [questions[id] ?? "", getQuestionAnswerText(answer.answers[id])])
      .filter(Boolean),
  };
}

/** A message that changed an answer shows the same kind of card, not its own words. */
function changedCardText(item: OrchestrationV2TurnItem) {
  if (item.type !== "user_message" || item.createdBy !== "user" || item.linkedPeer) return;
  const change = readAnswerChange(item);
  return change ? cardText(change).texts : undefined;
}

function cardSegments(
  texts: readonly string[],
  cwd: string | undefined,
  skills: TextKey["skills"],
) {
  return texts.flatMap((text) => parseText(textKey("user_message", { text }, cwd, skills)));
}

/** For simple messages, Markdown can discard punctuation or join letters, but
 * cannot invent a word. Allow one whitespace-delimited code span (its file
 * chip shows the basename) and standalone images. A matching image name
 * can add parent folders from the working directory to the file chip. */
function possibleLetters(text: string, cwd: string | undefined): string | undefined {
  if (!text || text.includes("::")) return undefined;
  const prose = text
    .replace(/^!\[[\w .-]*\]\([\w./-]+\)$/gm, "")
    .replace(/^```\w*$/gm, "")
    .replace(/(?:^|\s)`\w+(?:[./]\w+)*`(?=\s|$)/, "");
  if (/[^a-zA-Z0-9 \r\n.,!?:;'"()*_#={}-]/.test(prose)) return undefined;
  const letters = text.replace(/[^a-zA-Z]/g, "").toLowerCase();
  return text.includes("![") && cwd ? letters + " " + cwd.toLowerCase() : letters;
}

function countDocument(
  entryId: string,
  runId: FindDocument["runId"],
  segments: readonly ThreadSearchSegment[],
  query: string,
  starts?: readonly number[],
): FindDocument {
  if (!starts?.length)
    return {
      entryId,
      runId,
      count: segments.reduce((sum, text) => sum + countThreadSearchOccurrences(text, query), 0),
    };
  // Translate the Markdown boundaries into occurrence numbers while counting this query.
  const matchesBefore: number[] = [];
  let count = 0;
  for (const [i, text] of segments.entries()) {
    while (starts[matchesBefore.length] === i) matchesBefore.push(count);
    count += countThreadSearchOccurrences(text, query);
  }
  return { entryId, runId, count, matchesBefore };
}

function matchIn(document: FindDocument, occurrence: number) {
  const before = document.matchesBefore;
  const index = before?.findLastIndex((start) => start <= occurrence) ?? -1;
  return {
    entryId: document.entryId,
    runId: document.runId,
    occurrence,
    ...(before && index >= 0 ? { report: { index: index + 1, before: before[index]! } } : {}),
  };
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
  const answers = new Map<string, readonly string[]>();
  for (const { item } of items) {
    if (item.type === "user_input_request" && item.questionAnswer) {
      const { messageId, texts } = cardText(item.questionAnswer);
      answers.set(messageId, texts);
    }
  }
  const skills = input.skills ?? [];
  const openReports = input.openReports && new Set(input.openReports);
  const searchable = items
    .map(({ item }) => item)
    .filter(
      (item): item is FoundItem =>
        item.type === "assistant_message" ||
        item.type === "proposed_plan" ||
        (item.type === "subagent" && input.subagents === true) ||
        item.type === "user_message",
    );
  const docs = searchable.map((item): FindDocument => {
    const answer =
      item.type === "user_message"
        ? (answers.get(item.messageId) ?? changedCardText(item))
        : undefined;
    if (item.type === "subagent") {
      const card = subagentSegments(item, openReports);
      for (let i = 0; i < card.parts.length; i++) card.readPart(i);
      return countDocument(item.id, item.runId, card.segments, input.query, card.reportStarts);
    }
    const segments = answer
      ? cardSegments(answer, cwd, skills)
      : parseText(textKey(item.type, item, cwd, skills));
    return countDocument(
      item.type === "proposed_plan" ? item.id : item.messageId,
      item.runId,
      segments,
      input.query,
    );
  });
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
    match: selected.document === null ? null : matchIn(selected.document, selected.occurrence),
  };
}

/** A chat's texts stay in memory this long after its last search. */
const TEXTS_KEPT = "1 minute";
/** The texts of all kept chats together. Larger chats keep only counts and message ids. */
const MAX_KEPT_CHARACTERS = 32 * 1024 * 1024;
const MAX_KEPT_COUNTS = 8;
/** Long enough to be worth a turn of the event loop, short enough that no chat notices. */
const WORK_SLICE_MS = 4;

const itemKey = (threadId: string, itemId: string) => `${threadId}\n${itemId}`;

const charactersOf = (chat: ChatTexts) => {
  let characters = 0;
  for (const {
    payload,
    text,
    candidate,
    segments,
    entryId,
    runId,
    answer,
  } of chat.items.values()) {
    if (answer) for (const field of answer.texts) characters += field.length;
    if (candidate) characters += candidate.key.text.length + candidate.letters.length;
    characters += payload?.length ?? 0;
    // Reserve room for its lowercase letters, as long as we still hold the raw text.
    if (text !== undefined) characters += text.length * 2 + entryId.length + (runId?.length ?? 0);
    if (segments !== undefined)
      for (const segment of segments)
        characters +=
          typeof segment === "string"
            ? segment.length
            : segment.filePath.length + segment.label.length;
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
      readonly columns: Statement.Fragment;
    },
  ) => Effect.Effect<readonly FindRow[], SqlError.SqlError | ProjectionStoreV2Error>,
  maxKeptCharacters = MAX_KEPT_CHARACTERS,
) {
  const sql = yield* SqlClient.SqlClient;
  const encodeChatKey = Schema.encodeEffect(
    Schema.fromJsonString(
      Schema.Struct({
        threadId: ThreadId,
        cwd: Schema.optional(Schema.String),
        skills: OrchestrationV2SearchThreadInput.fields.skills,
        subagents: Schema.Boolean,
        openReports: OrchestrationV2SearchThreadInput.fields.openReports,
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
  const keys = sql`thread_id AS sourceThreadId, turn_item_id AS sourceItemId`;
  const details = sql`${keys}, run_id,
    COALESCE(json_extract(payload_json, '$.messageId'), turn_item_id) AS entry_id,
    json_extract(payload_json, '$.type') AS item_type`;
  // The ordered scan already visits these rows. Bring short items along, leaving large
  // bodies to the bounded reads below. For ordinary messages just the text suffices.
  // Escaped UTF-16 stays in JSON: extracting a lone surrogate in SQLite replaces it.
  const coldColumns = sql`${details},
    CASE WHEN octet_length(payload_json) <= 4096 AND type NOT IN ('user_message','assistant_message')
      THEN payload_json END AS payload_json,
    CASE WHEN octet_length(payload_json) <= 4096 AND type IN ('user_message','assistant_message')
      AND json_extract(payload_json, '$.type') = type
      AND json_type(payload_json, '$.text') = 'text'
      AND json_type(payload_json, '$.context') IS NULL
      AND json_type(payload_json, '$.markdown') IS NULL
      AND COALESCE(json_type(payload_json, '$.streaming'), 'false') = 'false'
      AND instr(payload_json, '\\u') = 0
      THEN json_extract(payload_json, '$.text') END AS plain_text`;
  const load = Effect.fn("ThreadFind.load")(function* (
    threadId: ThreadId,
    rows: readonly FindRow[],
    items: Map<string, FindItem>,
  ) {
    const sources = yield* encodeSources(
      rows.map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
    );
    const stored = yield* sql<StoredFindItem>`
      SELECT ${details}, payload_json
      FROM orchestration_v2_projection_turn_items AS item
      JOIN json_each(${sources}) AS wanted
        ON item.thread_id = json_extract(wanted.value, '$.threadId')
          AND item.turn_item_id = json_extract(wanted.value, '$.id')
    `;
    for (const row of stored) {
      items.set(itemKey(row.sourceThreadId, row.sourceItemId), readItem(row));
    }
    if (stored.length < rows.length) return yield* new ProjectionStoreReadError({ threadId });
  });
  // Messages with the same text share one parse. Small, because each entry can hold a large text.
  const parsedTexts = yield* Cache.make({
    capacity: 32,
    timeToLive: "1 minute",
    lookup: (key: TextKey) => Effect.sync(() => parseText(key)),
  });
  type KeptChat = ChatTexts | (ChatCounts & { readonly characters: number });
  const retainedCharacters = (chat: KeptChat) =>
    "items" in chat ? charactersOf(chat) : chat.characters;
  const chats = new Map<string, KeptChat>();
  const forgetting = yield* FiberMap.make<string>();
  /** Keeps what this search read for the next one, and lets the longest unused chats go. */
  const keep = Effect.fnUntraced(function* (key: string, chat: KeptChat) {
    const existing = chats.get(key);
    if (existing !== undefined && existing.sequence > chat.sequence) return;
    chats.delete(key);
    if (
      existing !== undefined &&
      existing.sequence === chat.sequence &&
      existing.counts !== chat.counts
    ) {
      for (const [query, docs] of existing.counts) {
        if (!chat.counts.has(query)) chat.counts.set(query, docs);
      }
      while (chat.counts.size > MAX_KEPT_COUNTS) {
        const oldest = chat.counts.keys().next().value;
        if (oldest === undefined) break;
        chat.counts.delete(oldest);
      }
    }
    let characters = retainedCharacters(chat);
    let entry = chat;
    if ("items" in chat && characters > maxKeptCharacters) {
      // The count map fills as the search finishes. It holds no references to the texts.
      const { sequence, sourceThreadIds, counts } = chat;
      characters = 0;
      for (const message of chat.messages)
        characters += message.entryId.length + (message.runId?.length ?? 0);
      if (characters > maxKeptCharacters) return;
      entry = { sequence, sourceThreadIds, counts, characters };
    }
    for (const [other, texts] of [...chats].toReversed()) {
      characters += retainedCharacters(texts);
      if (characters > maxKeptCharacters) chats.delete(other);
    }
    chats.set(key, entry);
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
      -- Seek the last event of each source. MAX over an IN list can walk
      -- backwards through every newer chat on each keystroke.
      SELECT COALESCE(MAX((
        SELECT MAX(sequence) FROM orchestration_events
          INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE application_event_version = 2 AND aggregate_kind = 'thread'
          AND stream_id = source_threads.thread_id
      )), 0) AS sequence FROM source_threads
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
      const key = yield* encodeChatKey({
        threadId,
        cwd,
        skills: input.skills ?? [],
        subagents,
        ...(subagents && input.openReports?.length ? { openReports: input.openReports } : {}),
      });
      const known = chats.get(key);
      if (known && known.sequence === (yield* readRevision(known.sourceThreadIds))) {
        const counted = known.counts.get(input.query);
        if (counted) return { key, chat: known, counted };
        if ("items" in known) return { key, cwd, chat: known };
      }
      const candidates = yield* readIndex(threadId, {
        inherited: active[0].fork_type === "run",
        types: SEARCHED_ITEM_TYPES.filter((type) => subagents || type !== "subagent"),
        columns: known && "items" in known ? keys : coldColumns,
      });
      const sourceThreadIds = [
        ...new Set([threadId, ...candidates.map((row) => row.sourceThreadId)]),
      ];
      const sequence = yield* readRevision(sourceThreadIds);
      const items = new Map<string, FindItem>();
      if (known && "items" in known) {
        const changed = yield* readChangedItems(known);
        for (const { sourceThreadId, sourceItemId } of candidates) {
          const id = itemKey(sourceThreadId, sourceItemId);
          const item = changed.has(id) ? undefined : known.items.get(id);
          if (item) items.set(id, item);
        }
      }
      const missing: FindRow[] = [];
      for (const row of candidates) {
        const id = itemKey(row.sourceThreadId, row.sourceItemId);
        if ("payload_json" in row && (row.payload_json !== null || row.plain_text != null))
          items.set(id, readItem(row));
        else if (!items.has(id)) missing.push(row);
      }
      for (let start = 0; start < missing.length; start += 128)
        yield* load(threadId, missing.slice(start, start + 128), items);
      // The message fixes the order and jump target. Only the card knows the displayed
      // words. Cache them on the card so a new revision of either half cannot stale the other.
      const answers = new Map<string, FindItem>();
      for (const item of items.values()) {
        if (item.type !== "user_input_request") continue;
        if (item.payload !== undefined) {
          const card = yield* decodeItem(item.payload);
          if (card.type === "user_input_request" && card.questionAnswer)
            item.answer = cardText(card.questionAnswer);
          item.payload = undefined;
        }
        if (item.answer) answers.set(item.answer.messageId, item);
      }
      // The chat never shows such a message's own words while its card has the answer.
      const uncovered: FindRow[] = [];
      for (const row of candidates) {
        const item = items.get(itemKey(row.sourceThreadId, row.sourceItemId))!;
        if (item.type !== "user_message") continue;
        if (answers.has(item.entryId)) {
          item.payload = item.text = item.candidate = item.segments = undefined;
        } else if (
          item.payload === undefined &&
          item.text === undefined &&
          item.candidate === undefined &&
          item.segments === undefined
        ) {
          uncovered.push(row);
        }
      }
      for (let start = 0; start < uncovered.length; start += 128)
        yield* load(threadId, uncovered.slice(start, start + 128), items);
      const chat: ChatTexts = {
        sequence,
        sourceThreadIds,
        items,
        answers,
        messages: candidates.flatMap((row) => {
          const item = items.get(itemKey(row.sourceThreadId, row.sourceItemId))!;
          return item.type === "user_input_request" ? [] : [item];
        }),
        counts: known && known.sequence === sequence ? known.counts : new Map(),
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
        const result = yield* readChat(input);
        yield* keep(result.key, result.chat);
        const { sequence } = result.chat;
        if (result.counted) {
          const { counted } = result;
          return Stream.succeed(resultForSelection(selectMatch(counted, input), counted, sequence));
        }
        const { cwd, chat } = result;
        const { messages } = chat;
        const openReports = input.openReports && new Set(input.openReports);
        const word = input.query.match(/[a-zA-Z]{3,}/)?.[0].toLowerCase();
        const showing = Effect.fnUntraced(function* (item: FindItem) {
          if (item.segments !== undefined) return item.segments;
          const readError = (cause: unknown) =>
            new ProjectionStoreReadError({ threadId: input.threadId, cause });
          let segments: readonly ThreadSearchSegment[];
          if (item.answer) {
            segments = cardSegments(item.answer.texts, cwd, input.skills ?? []);
            item.answer.texts = [];
          } else if (item.type === "subagent") {
            const card = subagentSegments(
              yield* decodeSubagent(item.payload).pipe(Effect.mapError(readError)),
              openReports,
            );
            for (let i = 0; i < card.parts.length; i++) {
              card.readPart(i);
              if (performance.now() - sliceStartedAt > WORK_SLICE_MS) {
                yield* Effect.yieldNow;
                sliceStartedAt = performance.now();
              }
            }
            segments = card.segments;
            item.reportStarts = card.reportStarts;
          } else {
            const changed =
              item.type === "user_message" &&
              item.payload?.includes(`"${ANSWER_CHANGE_CONTEXT_KIND}"`)
                ? changedCardText(yield* decodeItem(item.payload).pipe(Effect.mapError(readError)))
                : undefined;
            if (changed) {
              item.segments = cardSegments(changed, cwd, input.skills ?? []);
              item.payload = undefined;
              return item.segments;
            }
            let key = item.candidate?.key;
            if (!key) {
              const text =
                item.text !== undefined
                  ? { text: item.text }
                  : yield* decodeText(item.payload).pipe(Effect.mapError(readError));
              key = textKey(item.type, text, cwd, input.skills ?? []);
              if (word && key.role !== "plan") {
                const letters = possibleLetters(key.text, cwd);
                if (letters !== undefined && !letters.includes(word)) {
                  // The next keystroke can test these letters without decoding the item again.
                  const budget =
                    item.text === undefined ? (item.payload?.length ?? 0) : item.text.length * 2;
                  if (key.text.length + letters.length <= budget) {
                    item.candidate = { key, letters };
                    item.text = undefined;
                    item.payload = undefined;
                  }
                  return [];
                }
              }
            }
            segments = yield* Cache.get(parsedTexts, key);
          }
          item.candidate = undefined;
          item.segments = segments;
          item.text = undefined;
          item.payload = undefined;
          return segments;
        });
        const documents = new Map<FindItem, FindDocument>();
        let sliceStartedAt = performance.now();
        const count = Effect.fnUntraced(function* (message: FindItem) {
          const cached = documents.get(message);
          if (cached) return cached;
          const source =
            message.type === "user_message"
              ? (chat.answers.get(message.entryId) ?? message)
              : message;
          const segments =
            word && source.candidate && !source.candidate.letters.includes(word)
              ? []
              : (source.segments ?? (yield* showing(source)));
          const document = countDocument(
            message.entryId,
            message.runId,
            segments,
            input.query,
            source.reportStarts,
          );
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
            match: matchIn(document, occurrence),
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
