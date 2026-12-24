import {
  makeCheckpoint,
  makeRowsToJson,
  stringifyWith,
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
} from "@t3tools/client-runtime/platform";
import {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import {
  dedupeSnapshotBodies,
  makeDedupedBodyMemo,
} from "@t3tools/shared/orchestrationV2DedupedBodies";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  hasOnlyAllowedKeys,
  isNonNegativeInt,
  isNullableTrimmedNonEmptyString,
  isPlainObject,
  isSafeInt,
  isTrimmedNonEmptyString,
  parseIsoUtc,
  parseNullableIsoUtc,
} from "./cache-decode-fast";

// A separate mobile cache version prevents an older app from reading compacted
// bodies without restoring them. The existing shared format is still readable.
export const MOBILE_THREAD_CACHE_SCHEMA_VERSION = 6;
const CompactStoredThreadSnapshot = StoredOrchestrationThreadSnapshot.mapFields((fields) => ({
  ...fields,
  schemaVersion: Schema.Literal(MOBILE_THREAD_CACHE_SCHEMA_VERSION),
  firstScreen: Schema.optionalKey(Schema.String),
  snapshot: fields.snapshot.mapFields((snapshotFields) => ({
    ...snapshotFields,
    projection: Schema.toCodecJson(OrchestrationV2ThreadProjection),
    turnItemsOmitLocalVisible: Schema.optionalKey(Schema.Literal(true)),
  })),
}));
const MAX_JSON_LENGTH = 4 * 1024 * 1024;
// Every list goes through its canonical codec row by row, and its JSON text joins the rest at the end.
const {
  thread: ThreadJson,
  updatedAt: UpdatedAtJson,
  ...lists
} = OrchestrationV2ThreadProjection.fields;
const encodeEnvelope = Schema.encodeEffect(
  CompactStoredThreadSnapshot.mapFields((fields) => ({
    ...fields,
    snapshot: fields.snapshot.mapFields((snapshot) => ({
      ...snapshot,
      projection: Schema.Struct({
        thread: Schema.toCodecJson(ThreadJson),
        updatedAt: Schema.toCodecJson(UpdatedAtJson),
      }),
    })),
  })),
);
type ListKey = keyof typeof lists;
const listCodecs = Object.entries(lists).map(([key, list]) => ({
  key: key as ListKey,
  encode: Schema.encodeUnknownEffect(Schema.toCodecJson(list as Schema.Codec<unknown, unknown>)),
}));
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeLegacyRecord = Schema.decodeUnknownEffect(StoredOrchestrationThreadSnapshot);
const decodeCompactRecord = Schema.decodeUnknownEffect(CompactStoredThreadSnapshot);
const decodeMessagesArray = Schema.decodeUnknownEffect(Schema.toCodecJson(lists.messages));
const decodeTurnItemsArray = Schema.decodeUnknownEffect(Schema.toCodecJson(lists.turnItems));
const decodeVisibleTurnItemsArray = Schema.decodeUnknownEffect(
  Schema.toCodecJson(lists.visibleTurnItems),
);
const sameTurnItem = Schema.toEquivalence(OrchestrationV2TurnItem);

const ACTORS = new Set(["user", "agent", "system"]);
const CREATION_SOURCES = new Set(["web", "mobile", "mcp", "provider", "server", "workflows"]);
const MESSAGE_ROLES = new Set(["user", "assistant", "system"]);
const TURN_ITEM_STATUSES = new Set([
  "idle",
  "pending",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
const USER_INPUT_INTENTS = new Set([
  "turn_start",
  "queued_turn",
  "steer",
  "promoted_queued_to_steer",
]);
const VISIBILITIES = new Set(["local", "inherited", "synthetic"]);

const MESSAGE_KEYS = new Set([
  "id",
  "threadId",
  "runId",
  "nodeId",
  "role",
  "text",
  "attachments",
  "streaming",
  "createdBy",
  "creationSource",
  "createdAt",
  "updatedAt",
  "scheduledTaskId",
]);

const BASE_ITEM_KEY_LIST = [
  "id",
  "threadId",
  "runId",
  "nodeId",
  "providerThreadId",
  "providerTurnId",
  "nativeItemRef",
  "parentItemId",
  "ordinal",
  "status",
  "title",
  "startedAt",
  "completedAt",
  "updatedAt",
  "toolNonExecutionKind",
  "toolSurface",
  "type",
] as const;

const REASONING_ITEM_KEYS = new Set([...BASE_ITEM_KEY_LIST, "text", "streaming"]);
const USER_MESSAGE_ITEM_KEYS = new Set([
  ...BASE_ITEM_KEY_LIST,
  "createdBy",
  "creationSource",
  "messageId",
  "scheduledTaskId",
  "inputIntent",
  "agentWasWaiting",
  "text",
  "textOmitted",
  "attachments",
]);
const ASSISTANT_MESSAGE_ITEM_KEYS = new Set([
  ...BASE_ITEM_KEY_LIST,
  "messageId",
  "text",
  "cutText",
  "textOmitted",
  "attachments",
  "streaming",
]);
const COMMAND_EXECUTION_ITEM_KEYS = new Set([
  ...BASE_ITEM_KEY_LIST,
  "input",
  "output",
  "outputOmitted",
  "outputIndicatesFailure",
  "exitCode",
  "monitor",
  "wakesAgent",
]);
const FILE_CHANGE_ITEM_KEYS = new Set([
  ...BASE_ITEM_KEY_LIST,
  "fileName",
  "additions",
  "deletions",
  "diffStr",
  "diffOmitted",
  "oldStr",
  "newStr",
]);
const DYNAMIC_TOOL_ITEM_KEYS = new Set([
  ...BASE_ITEM_KEY_LIST,
  "toolName",
  "viewedImagePath",
  "input",
  "output",
  "outputOmitted",
]);
const PROJECTED_ITEM_KEYS = new Set([
  "position",
  "visibility",
  "sourceThreadId",
  "sourceItemId",
  "item",
]);

function tryFastHydrateMessage(raw: unknown): OrchestrationV2ConversationMessage | null {
  if (!isPlainObject(raw) || !hasOnlyAllowedKeys(raw, MESSAGE_KEYS)) return null;
  if (
    !isTrimmedNonEmptyString(raw.id) ||
    !isTrimmedNonEmptyString(raw.threadId) ||
    !isNullableTrimmedNonEmptyString(raw.runId) ||
    !isNullableTrimmedNonEmptyString(raw.nodeId) ||
    typeof raw.role !== "string" ||
    !MESSAGE_ROLES.has(raw.role) ||
    typeof raw.text !== "string" ||
    !Array.isArray(raw.attachments) ||
    raw.attachments.length > 0 ||
    typeof raw.streaming !== "boolean" ||
    typeof raw.createdBy !== "string" ||
    !ACTORS.has(raw.createdBy) ||
    typeof raw.creationSource !== "string" ||
    !CREATION_SOURCES.has(raw.creationSource) ||
    (raw.scheduledTaskId !== undefined && !isTrimmedNonEmptyString(raw.scheduledTaskId))
  ) {
    return null;
  }
  const createdAt = parseIsoUtc(raw.createdAt);
  const updatedAt = parseIsoUtc(raw.updatedAt);
  if (createdAt === undefined || updatedAt === undefined) return null;
  raw.createdAt = createdAt;
  raw.updatedAt = updatedAt;
  return raw as unknown as OrchestrationV2ConversationMessage;
}

function tryFastHydrateTurnItem(raw: unknown): OrchestrationV2TurnItem | null {
  if (!isPlainObject(raw) || typeof raw.type !== "string") return null;

  let allowedKeys: ReadonlySet<string>;
  switch (raw.type) {
    case "reasoning":
      allowedKeys = REASONING_ITEM_KEYS;
      break;
    case "user_message":
      allowedKeys = USER_MESSAGE_ITEM_KEYS;
      break;
    case "assistant_message":
      allowedKeys = ASSISTANT_MESSAGE_ITEM_KEYS;
      break;
    case "command_execution":
      allowedKeys = COMMAND_EXECUTION_ITEM_KEYS;
      break;
    case "file_change":
      allowedKeys = FILE_CHANGE_ITEM_KEYS;
      break;
    case "dynamic_tool":
      allowedKeys = DYNAMIC_TOOL_ITEM_KEYS;
      break;
    default:
      return null;
  }

  if (!hasOnlyAllowedKeys(raw, allowedKeys)) return null;
  if (
    !isTrimmedNonEmptyString(raw.id) ||
    !isTrimmedNonEmptyString(raw.threadId) ||
    !isNullableTrimmedNonEmptyString(raw.runId) ||
    !isNullableTrimmedNonEmptyString(raw.nodeId) ||
    !isNullableTrimmedNonEmptyString(raw.providerThreadId) ||
    !isNullableTrimmedNonEmptyString(raw.providerTurnId) ||
    raw.nativeItemRef !== null ||
    !isNullableTrimmedNonEmptyString(raw.parentItemId) ||
    !isNonNegativeInt(raw.ordinal) ||
    typeof raw.status !== "string" ||
    !TURN_ITEM_STATUSES.has(raw.status) ||
    !(raw.title === null || typeof raw.title === "string") ||
    (raw.toolNonExecutionKind !== undefined && typeof raw.toolNonExecutionKind !== "string") ||
    (raw.toolSurface !== undefined &&
      raw.toolSurface !== "browser" &&
      raw.toolSurface !== "computer")
  ) {
    return null;
  }

  switch (raw.type) {
    case "reasoning":
      if (typeof raw.text !== "string" || typeof raw.streaming !== "boolean") return null;
      break;
    case "user_message":
      if (
        typeof raw.createdBy !== "string" ||
        !ACTORS.has(raw.createdBy) ||
        typeof raw.creationSource !== "string" ||
        !CREATION_SOURCES.has(raw.creationSource) ||
        !isTrimmedNonEmptyString(raw.messageId) ||
        (raw.scheduledTaskId !== undefined && !isTrimmedNonEmptyString(raw.scheduledTaskId)) ||
        typeof raw.inputIntent !== "string" ||
        !USER_INPUT_INTENTS.has(raw.inputIntent) ||
        (raw.agentWasWaiting !== undefined && raw.agentWasWaiting !== true) ||
        typeof raw.text !== "string" ||
        (raw.textOmitted !== undefined && raw.textOmitted !== true) ||
        !Array.isArray(raw.attachments) ||
        raw.attachments.length > 0
      ) {
        return null;
      }
      break;
    case "assistant_message":
      if (
        !isTrimmedNonEmptyString(raw.messageId) ||
        typeof raw.text !== "string" ||
        (raw.cutText !== undefined && typeof raw.cutText !== "string") ||
        (raw.textOmitted !== undefined && raw.textOmitted !== true) ||
        (raw.attachments !== undefined &&
          (!Array.isArray(raw.attachments) || raw.attachments.length > 0)) ||
        typeof raw.streaming !== "boolean"
      ) {
        return null;
      }
      break;
    case "command_execution":
      if (
        typeof raw.input !== "string" ||
        (raw.output !== undefined && typeof raw.output !== "string") ||
        (raw.outputOmitted !== undefined && typeof raw.outputOmitted !== "boolean") ||
        (raw.outputIndicatesFailure !== undefined &&
          typeof raw.outputIndicatesFailure !== "boolean") ||
        (raw.exitCode !== undefined && !isSafeInt(raw.exitCode)) ||
        (raw.monitor !== undefined && typeof raw.monitor !== "boolean") ||
        (raw.wakesAgent !== undefined && raw.wakesAgent !== true)
      ) {
        return null;
      }
      break;
    case "file_change":
      if (
        !isTrimmedNonEmptyString(raw.fileName) ||
        (raw.additions !== undefined && !isNonNegativeInt(raw.additions)) ||
        (raw.deletions !== undefined && !isNonNegativeInt(raw.deletions)) ||
        (raw.diffStr !== undefined && typeof raw.diffStr !== "string") ||
        (raw.diffOmitted !== undefined && typeof raw.diffOmitted !== "boolean") ||
        (raw.oldStr !== undefined && typeof raw.oldStr !== "string") ||
        (raw.newStr !== undefined && typeof raw.newStr !== "string")
      ) {
        return null;
      }
      break;
    case "dynamic_tool":
      if (
        !isNullableTrimmedNonEmptyString(raw.toolName) ||
        (raw.viewedImagePath !== undefined && !isTrimmedNonEmptyString(raw.viewedImagePath)) ||
        !("input" in raw) ||
        (raw.outputOmitted !== undefined && typeof raw.outputOmitted !== "boolean")
      ) {
        return null;
      }
      break;
  }

  const startedAt = parseNullableIsoUtc(raw.startedAt);
  const completedAt = parseNullableIsoUtc(raw.completedAt);
  const updatedAt = parseIsoUtc(raw.updatedAt);
  if (startedAt === undefined || completedAt === undefined || updatedAt === undefined) return null;
  raw.startedAt = startedAt;
  raw.completedAt = completedAt;
  raw.updatedAt = updatedAt;
  return raw as unknown as OrchestrationV2TurnItem;
}

function tryFastHydrateProjectedTurnItem(raw: unknown): OrchestrationV2ProjectedTurnItem | null {
  if (!isPlainObject(raw) || !hasOnlyAllowedKeys(raw, PROJECTED_ITEM_KEYS)) return null;
  if (
    !isNonNegativeInt(raw.position) ||
    typeof raw.visibility !== "string" ||
    !VISIBILITIES.has(raw.visibility) ||
    !isTrimmedNonEmptyString(raw.sourceThreadId) ||
    !isTrimmedNonEmptyString(raw.sourceItemId)
  ) {
    return null;
  }
  const item = tryFastHydrateTurnItem(raw.item);
  if (item === null) return null;
  raw.item = item;
  return raw as unknown as OrchestrationV2ProjectedTurnItem;
}

const hydrateMessages = Effect.fnUntraced(function* (rawMessages: ReadonlyArray<unknown>) {
  const result: Array<OrchestrationV2ConversationMessage> = [];
  for (let index = 0; index < rawMessages.length; index += 1) {
    const fast = tryFastHydrateMessage(rawMessages[index]);
    if (fast !== null) {
      result.push(fast);
    } else {
      const decoded = yield* decodeMessagesArray([rawMessages[index]]);
      result.push(decoded[0]!);
    }
  }
  return result;
});

const hydrateTurnItems = Effect.fnUntraced(function* (rawItems: ReadonlyArray<unknown>) {
  const result: Array<OrchestrationV2TurnItem> = [];
  for (let index = 0; index < rawItems.length; index += 1) {
    const fast = tryFastHydrateTurnItem(rawItems[index]);
    if (fast !== null) {
      result.push(fast);
    } else {
      const decoded = yield* decodeTurnItemsArray([rawItems[index]]);
      for (let decodedIndex = 0; decodedIndex < decoded.length; decodedIndex += 1) {
        result.push(decoded[decodedIndex]!);
      }
    }
  }
  return result;
});

const hydrateVisibleTurnItems = Effect.fnUntraced(function* (rawRows: ReadonlyArray<unknown>) {
  const result: Array<OrchestrationV2ProjectedTurnItem> = [];
  for (let index = 0; index < rawRows.length; index += 1) {
    const fast = tryFastHydrateProjectedTurnItem(rawRows[index]);
    if (fast !== null) {
      result.push(fast);
    } else {
      const decoded = yield* decodeVisibleTurnItemsArray([rawRows[index]]);
      for (let decodedIndex = 0; decodedIndex < decoded.length; decodedIndex += 1) {
        result.push(decoded[decodedIndex]!);
      }
    }
  }
  return result;
});

/** Sixteen tool calls may render as one short row. Include the last exchange
 * so opening an active chat doesn't show only a single tool or history button.
 * This is display-only. The resumable snapshot keeps all of the intervening work. */
export function firstScreenRows<T extends { readonly item: { readonly type: string } }>(
  rows: ReadonlyArray<T>,
) {
  const isMessage = (row: T) =>
    row.item.type === "user_message" || row.item.type === "assistant_message";
  const tail = rows.slice(-16);
  let missing = 2 - tail.filter(isMessage).length;
  for (let index = rows.length - 17; missing > 0 && index >= 0; index--) {
    const row = rows[index]!;
    if (isMessage(row)) {
      tail.unshift(row);
      missing--;
    }
  }
  return tail;
}

function firstScreenProjection(projection: OrchestrationV2ThreadProjection) {
  const visibleTurnItems = firstScreenRows(projection.visibleTurnItems);
  const items = new Set(visibleTurnItems.map((row) => row.sourceItemId));
  const runIds = new Set(visibleTurnItems.map((row) => row.item.runId));
  const runs = projection.runs.filter(
    (run) =>
      runIds.has(run.id) || ["preparing", "starting", "running", "waiting"].includes(run.status),
  );
  const nodeIds = new Set(visibleTurnItems.map((row) => row.item.nodeId));
  for (const run of runs) nodeIds.add(run.rootNodeId);
  const messageIds = new Set(runs.map((run) => run.userMessageId));
  const checkpointIds = new Set(runs.map((run) => run.checkpointId));
  const planIds = new Set<string>();
  for (const { item } of visibleTurnItems) {
    if (item.type === "user_message" || item.type === "assistant_message")
      messageIds.add(item.messageId);
    if (item.type === "checkpoint") checkpointIds.add(item.checkpointId);
    if (item.type === "proposed_plan" || item.type === "todo_list") planIds.add(item.planId);
  }
  return {
    ...projection,
    runs,
    attempts: projection.attempts.filter((attempt) => runs.some((run) => run.id === attempt.runId)),
    nodes: projection.nodes.filter((node) => nodeIds.has(node.id)),
    messages: projection.messages.filter((message) => messageIds.has(message.id)),
    checkpoints: projection.checkpoints.filter((checkpoint) => checkpointIds.has(checkpoint.id)),
    plans: projection.plans.filter((plan) => planIds.has(plan.id)),
    contextHandoffs: projection.contextHandoffs.filter((handoff) =>
      runs.some((run) => run.contextHandoffId === handoff.id),
    ),
    turnItems: projection.turnItems.filter((item) => items.has(item.id)),
    visibleTurnItems,
  };
}

function compactLocalItems(projection: OrchestrationV2ThreadProjection) {
  let omitted = 0;
  for (const row of projection.visibleTurnItems) {
    if (row.visibility !== "local" && row.sourceThreadId !== projection.thread.id) continue;
    const item = projection.turnItems[omitted];
    // A legacy cache was parsed twice, so equal rows need not share an object.
    // Hidden or differently ordered items must stay in the persisted array.
    if (item === undefined || (item !== row.item && !sameTurnItem(item, row.item))) return null;
    omitted++;
  }
  return omitted === 0 ? null : { ...projection, turnItems: projection.turnItems.slice(omitted) };
}

export function makeStoredThreadSnapshotEncoder() {
  const memo = makeDedupedBodyMemo();
  const rowsToJson = makeRowsToJson();
  const encodeSnapshot = Effect.fnUntraced(function* (
    stored: typeof StoredOrchestrationThreadSnapshot.Type,
    checkpoint: Effect.Effect<void>,
  ) {
    const deduped = dedupeSnapshotBodies(stored.snapshot.projection, memo);
    const compact = compactLocalItems(deduped);
    const projection: Pick<OrchestrationV2ThreadProjection, ListKey> = compact ?? deduped;
    const texts: Record<string, string> = {};
    let length = 0;
    for (const { key, encode } of listCodecs) {
      const text = yield* rowsToJson<object>(projection[key], encode, checkpoint);
      if (text === undefined || (length += text.length) > MAX_JSON_LENGTH) return undefined;
      texts[key] = text;
    }
    yield* checkpoint;
    const envelope = yield* encodeEnvelope({
      ...stored,
      schemaVersion: MOBILE_THREAD_CACHE_SCHEMA_VERSION,
      snapshot: {
        ...stored.snapshot,
        ...(compact === null ? {} : { turnItemsOmitLocalVisible: true }),
      },
    });
    return stringifyWith(envelope, {
      snapshot: stringifyWith(envelope.snapshot, {
        projection: stringifyWith(envelope.snapshot.projection, texts),
      }),
    });
  });
  return Effect.fnUntraced(function* (stored: typeof StoredOrchestrationThreadSnapshot.Type) {
    const checkpoint = makeCheckpoint();
    yield* checkpoint;
    const full = yield* encodeSnapshot(stored, checkpoint);
    if (full === undefined || full.length > MAX_JSON_LENGTH) return undefined;
    if (full.length <= 64 * 1024) return { payload: full, firstScreen: undefined };
    yield* checkpoint;
    const firstScreen = yield* encodeSnapshot(
      {
        ...stored,
        snapshot: {
          // This copy is display-only. Never give it the full copy's paging cursor.
          snapshotSequence: stored.snapshot.snapshotSequence,
          projection: firstScreenProjection(stored.snapshot.projection),
        },
      },
      checkpoint,
    );
    // The two are kept apart. A preview is never serialized into or parsed out of a
    // multi-megabyte transcript.
    return firstScreen === undefined || full.length + firstScreen.length > MAX_JSON_LENGTH
      ? undefined
      : { payload: full, firstScreen };
  });
}

export const encodeStoredThreadSnapshot = makeStoredThreadSnapshotEncoder();

export const decodeStoredThreadSnapshot = Effect.fnUntraced(function* (raw: string) {
  const parsed = yield* decodeJson(raw);
  if (isPlainObject(parsed) && parsed.schemaVersion === ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION) {
    return yield* decodeLegacyRecord(parsed);
  }
  let stored: typeof CompactStoredThreadSnapshot.Type;
  const rawProjection =
    isPlainObject(parsed) &&
    parsed.schemaVersion === MOBILE_THREAD_CACHE_SCHEMA_VERSION &&
    isPlainObject(parsed.snapshot) &&
    isPlainObject(parsed.snapshot.projection)
      ? parsed.snapshot.projection
      : null;
  if (
    rawProjection !== null &&
    isPlainObject(parsed) &&
    isPlainObject(parsed.snapshot) &&
    Array.isArray(rawProjection.messages) &&
    Array.isArray(rawProjection.turnItems) &&
    Array.isArray(rawProjection.visibleTurnItems)
  ) {
    const rawMessages: ReadonlyArray<unknown> = rawProjection.messages;
    const rawTurnItems: ReadonlyArray<unknown> = rawProjection.turnItems;
    const rawVisibleTurnItems: ReadonlyArray<unknown> = rawProjection.visibleTurnItems;
    const envelope = yield* decodeCompactRecord({
      ...parsed,
      ...(typeof parsed.firstScreen === "string" ? { firstScreen: "" } : {}),
      snapshot: {
        ...parsed.snapshot,
        projection: {
          ...rawProjection,
          messages: [],
          turnItems: [],
          visibleTurnItems: [],
        },
      },
    });
    const messages = yield* hydrateMessages(rawMessages);
    const turnItems = yield* hydrateTurnItems(rawTurnItems);
    const visibleTurnItems = yield* hydrateVisibleTurnItems(rawVisibleTurnItems);
    stored = {
      ...envelope,
      snapshot: {
        ...envelope.snapshot,
        projection: {
          ...envelope.snapshot.projection,
          messages,
          turnItems,
          visibleTurnItems,
        },
      },
    };
  } else {
    stored = yield* decodeCompactRecord(parsed);
  }
  const { firstScreen: _firstScreen, ...complete } = stored;
  const { turnItemsOmitLocalVisible, ...snapshot } = complete.snapshot;
  return {
    ...complete,
    snapshot: {
      ...snapshot,
      projection: boundedSnapshotProjection({ ...snapshot, turnItemsOmitLocalVisible }),
    },
  };
});
