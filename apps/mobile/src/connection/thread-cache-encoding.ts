import {
  makeCheckpoint,
  makeRowsToJson,
  stringifyWith,
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
} from "@t3tools/client-runtime/platform";
import { makeFastEffectDecoder } from "@t3tools/client-runtime/rpc/fast-codec";
import { OrchestrationV2ThreadProjection, OrchestrationV2TurnItem } from "@t3tools/contracts";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import {
  dedupeSnapshotBodies,
  makeDedupedBodyMemo,
} from "@t3tools/shared/orchestrationV2DedupedBodies";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { isPlainObject } from "./cache-decode-fast";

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
  // Only for the first screen of a load from the server; the app never asks for it.
  openingImages: _openingImages,
  // Tells the next load which saved turns were undone since.
  rolledBackRuns: RolledBackRuns,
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
        rolledBackRuns: RolledBackRuns,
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
const decodeCompactRecord = makeFastEffectDecoder(CompactStoredThreadSnapshot);
const sameTurnItem = Schema.toEquivalence(OrchestrationV2TurnItem);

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
  const stored = yield* decodeCompactRecord(parsed);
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
