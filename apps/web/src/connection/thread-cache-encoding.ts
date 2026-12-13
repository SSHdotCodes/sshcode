import { StoredOrchestrationThreadSnapshot } from "@t3tools/client-runtime/platform";
import {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import { dedupeSnapshotBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";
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

// The reducer preserves unchanged rows by reference. Never cache a failed
// encode or use a row's identifier to infer that its contents are unchanged.
function memoizeRows<Row extends object>(
  encode: (rows: readonly Row[]) => Effect.Effect<unknown, Schema.SchemaError>,
) {
  const canonical = new WeakMap<Row, unknown>();
  const omitted = new WeakMap<Row, unknown>();
  return Effect.fnUntraced(function* (
    rows: readonly Row[],
    source?: (row: Row, index: number) => Row,
  ) {
    const missing: Row[] = [];
    const positions: number[] = [];
    const result = rows.map((row, index) => {
      const key = source?.(row, index) ?? row;
      const cached = (row === key ? canonical : omitted).get(key);
      if (cached === undefined) {
        missing.push(row);
        positions.push(index);
      }
      return cached;
    });
    if (missing.length) {
      const fresh = (yield* encode(missing)) as readonly unknown[];
      positions.forEach((index, n) => {
        const row = missing[n]!;
        const key = source?.(row, index) ?? row;
        (key === row ? canonical : omitted).set(key, fresh[n]);
        result[index] = fresh[n];
      });
    }
    return result;
  });
}

// Each row has already gone through its canonical codec. A second toCodecJson
// on Schema.Unknown here would walk every cached object again.
const EncodedRows = Schema.declare<ReadonlyArray<unknown>>(Array.isArray, {
  toCodecJson: () => undefined,
});

const encodeCompact = Schema.encodeEffect(Schema.fromJsonString(CompactStoredThreadSnapshot));
const encodeWithRows = Schema.encodeEffect(
  Schema.fromJsonString(
    compactSnapshot(
      OrchestrationV2ThreadProjection.mapFields((fields) => ({
        ...fields,
        visibleTurnItems: EncodedRows,
        messages: EncodedRows,
      })),
    ),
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
  Schema.toCodecJson(OrchestrationV2ThreadProjection.fields.messages),
);
const encodeVisible = Schema.encodeEffect(
  Schema.toCodecJson(OrchestrationV2ThreadProjection.fields.visibleTurnItems),
);

/** Scoped to a live thread, so closing the chat releases its encoded copies. */
export function makeStoredThreadSnapshotEncoder() {
  const messagesFor = memoizeRows<OrchestrationV2ConversationMessage>(encodeMessages);
  const visibleFor = memoizeRows<OrchestrationV2ProjectedTurnItem>(encodeVisible);
  const firstRows = new WeakSet<OrchestrationV2ProjectedTurnItem>();
  return Effect.fnUntraced(function* (stored: typeof StoredOrchestrationThreadSnapshot.Type) {
    const projection = dedupeSnapshotBodies(stored.snapshot.projection);
    const compact = compactLocalItems(projection);
    const record = {
      ...stored,
      schemaVersion: WEB_THREAD_CACHE_SCHEMA_VERSION,
      snapshot: {
        ...stored.snapshot,
        projection: compact ?? projection,
        ...(compact === null ? {} : { turnItemsOmitLocalVisible: true as const }),
      },
    } as const;

    // A one-off save or a fresh history lacks reusable rows. Only populate
    // the maps when a subsequent save shares the same first row.
    const original = stored.snapshot.projection.visibleTurnItems;
    const first = original[0];
    if (!first || !firstRows.has(first)) {
      const encoded = yield* encodeCompact(record);
      if (first) firstRows.add(first);
      return encoded;
    }

    // Only messages have exactly two forms: the original and a fresh row
    // with its text omitted. These must not share an encoding if the message
    // record changes. Other items can omit different combinations of fields,
    // so key those by the actual row after deduplication.
    const visibleTurnItems = yield* visibleFor(projection.visibleTurnItems, (row, index) =>
      row.item.type === "user_message" || row.item.type === "assistant_message"
        ? original[index]!
        : row,
    );
    const messages = yield* messagesFor(projection.messages);
    return yield* encodeWithRows({
      ...record,
      snapshot: {
        ...record.snapshot,
        projection: { ...record.snapshot.projection, visibleTurnItems, messages },
      },
    });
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
