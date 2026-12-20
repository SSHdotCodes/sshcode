import { StoredOrchestrationThreadSnapshot } from "@t3tools/client-runtime/platform";
import {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import { dedupeSnapshotBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

// A separate web cache version prevents an older app from reading compacted
// bodies without restoring them. The existing shared format is still readable.
export const WEB_THREAD_CACHE_SCHEMA_VERSION = 6;
function compactSnapshot<Projection extends Schema.Top>(projection: Projection) {
  return StoredOrchestrationThreadSnapshot.mapFields((fields) => ({
    ...fields,
    schemaVersion: Schema.Literal(WEB_THREAD_CACHE_SCHEMA_VERSION),
    snapshot: fields.snapshot.mapFields((snapshotFields) => ({
      ...snapshotFields,
      projection: Schema.toCodecJson(projection),
      turnItemsOmitLocalVisible: Schema.optionalKey(Schema.Literal(true)),
    })),
  }));
}
const CompactStoredThreadSnapshot = compactSnapshot(OrchestrationV2ThreadProjection);

// Live projections are immutable. Keep only the last few MiB of serialized
// blocks per array. A changed row invalidates its whole block, even if its id
// is unchanged. No failed block can be reused.
const BLOCK_SIZE = 32;
const CACHE_CHARS = 8 * 1024 * 1024;
function memoizeRows<Row extends object>(
  encode: (rows: readonly Row[]) => Effect.Effect<string, Schema.SchemaError>,
) {
  type Block = { readonly rows: readonly Row[]; readonly json: string };
  let previous: readonly Block[] = [];
  return Effect.fnUntraced(function* (rows: readonly Row[], checkpoint: Effect.Effect<void>) {
    const blocks: Block[] = [];
    let json = "[";
    for (let start = 0; start < rows.length; start += BLOCK_SIZE) {
      const current = rows.slice(start, start + BLOCK_SIZE);
      let block = previous[start / BLOCK_SIZE];
      if (
        !block ||
        block.rows.length !== current.length ||
        !current.every((row, index) => block!.rows[index] === row)
      ) {
        yield* checkpoint;
        const encoded = yield* encode(current);
        // The codec emits a JSON array. Keep only its elements, so adjacent
        // blocks can be joined without parsing or escaping any user text.
        block = { rows: current, json: encoded.slice(1, -1) };
      }
      if (block.json) json += (json.length > 1 ? "," : "") + block.json;
      if (json.length <= CACHE_CHARS) blocks.push(block);
    }
    previous = blocks;
    return json + "]";
  });
}

// Supply fragments only for the three arrays encoded by their canonical
// codecs above. The rest of the envelope still passes through its own schema.
// In particular, a message that looks like JSON cannot substitute a field.
function stringifyWith(value: object, fragments: ReadonlyMap<string, string>): string {
  let json = "{";
  for (const [key, field] of Object.entries(value)) {
    const encoded = fragments.get(key) ?? JSON.stringify(field);
    if (encoded !== undefined)
      json += (json.length > 1 ? "," : "") + JSON.stringify(key) + ":" + encoded;
  }
  return json + "}";
}

const encodeWithRows = Schema.encodeEffect(
  compactSnapshot(
    OrchestrationV2ThreadProjection.mapFields((fields) => ({
      ...fields,
      visibleTurnItems: Schema.String,
      messages: Schema.String,
      turnItems: Schema.String,
    })),
  ),
);
const decodeStored = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([StoredOrchestrationThreadSnapshot, CompactStoredThreadSnapshot]),
  ),
);
const sameTurnItem = Schema.toEquivalence(OrchestrationV2TurnItem);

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

const encodeMessages = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadProjection.fields.messages)),
);
const encodeVisible = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.toCodecJson(OrchestrationV2ThreadProjection.fields.visibleTurnItems),
  ),
);

const encodeItems = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadProjection.fields.turnItems)),
);

/** Scoped to a live thread, so closing the chat releases its encoded copies. */
export function makeStoredThreadSnapshotEncoder(yieldToHost?: Effect.Effect<void>) {
  const messagesFor = memoizeRows<OrchestrationV2ConversationMessage>(encodeMessages);
  const visibleFor = memoizeRows<OrchestrationV2ProjectedTurnItem>(encodeVisible);
  const itemsFor = memoizeRows<OrchestrationV2TurnItem>(encodeItems);
  const omitted = new WeakMap<OrchestrationV2ProjectedTurnItem, OrchestrationV2ProjectedTurnItem>();
  return Effect.fnUntraced(function* (stored: typeof StoredOrchestrationThreadSnapshot.Type) {
    let since = yield* Clock.currentTimeMillis;
    const checkpoint =
      yieldToHost === undefined
        ? Effect.void
        : Effect.gen(function* () {
            if ((yield* Clock.currentTimeMillis) - since < 3) return;
            yield* yieldToHost;
            since = yield* Clock.currentTimeMillis;
          });

    const projection = dedupeSnapshotBodies(stored.snapshot.projection);
    const compact = compactLocalItems(projection);
    const source = stored.snapshot.projection.visibleTurnItems;
    // An unchanged message has two possible forms, with text or with
    // textOmitted. Give only the latter a stable, distinct identity.
    const rows = projection.visibleTurnItems.map((row, index) => {
      const original = source[index]!;
      if (
        row === original ||
        (row.item.type !== "user_message" && row.item.type !== "assistant_message")
      )
        return row;
      const previous = omitted.get(original);
      if (previous) return previous;
      omitted.set(original, row);
      return row;
    });
    const visibleTurnItems = yield* visibleFor(rows, checkpoint);
    const messages = yield* messagesFor(projection.messages, checkpoint);
    const turnItems = yield* itemsFor((compact ?? projection).turnItems, checkpoint);
    yield* checkpoint;
    const record = yield* encodeWithRows({
      ...stored,
      schemaVersion: WEB_THREAD_CACHE_SCHEMA_VERSION,
      snapshot: {
        ...stored.snapshot,
        projection: { ...projection, messages, visibleTurnItems, turnItems },
        ...(compact === null ? {} : { turnItemsOmitLocalVisible: true as const }),
      },
    });
    // toCodecJson erases the projection struct's encoded type to Json.
    const body = stringifyWith(
      record.snapshot.projection as object,
      new Map([
        ["messages", messages],
        ["turnItems", turnItems],
        ["visibleTurnItems", visibleTurnItems],
      ]),
    );
    const snapshot = stringifyWith(record.snapshot, new Map([["projection", body]]));
    return stringifyWith(record, new Map([["snapshot", snapshot]]));
  });
}

export const decodeStoredThreadSnapshot = Effect.fnUntraced(function* (raw: string) {
  const stored = yield* decodeStored(raw);
  if (stored.schemaVersion !== WEB_THREAD_CACHE_SCHEMA_VERSION) return stored;
  const { turnItemsOmitLocalVisible, ...snapshot } = stored.snapshot;
  return {
    ...stored,
    snapshot: {
      ...snapshot,
      projection: boundedSnapshotProjection({ ...snapshot, turnItemsOmitLocalVisible }),
    },
  };
});
