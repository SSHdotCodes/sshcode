import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { mapSnapshotRows, shouldYieldSnapshot, SNAPSHOT_BATCH_SIZE } from "./mapSnapshotRows.ts";

// Keep the encoder's keys in order, inserting the arrays whose JSON we already made.
function objectJson(
  record: Record<string, unknown>,
  parts: ReadonlyMap<string, ReadonlyArray<string>>,
) {
  const json = ["{"];
  for (const [key, value] of Object.entries(record)) {
    const ready = parts.get(key);
    const text = ready === undefined ? JSON.stringify(value) : undefined;
    if (ready === undefined && text === undefined) continue;
    if (json.length > 1) json.push(",");
    json.push(JSON.stringify(key), ":");
    if (ready !== undefined) {
      for (const part of ready) json.push(part);
    } else json.push(text!);
  }
  json.push("}");
  return json;
}

/**
 * Make one snapshot, letting other chats run between batches. Use the original encoder for
 * the envelope and each batch, so the schema still checks every row. If a batch fails, the
 * caller uses the whole schema to report the original field path and index. HTTP lists are
 * already in their final shape and need no envelope.
 */
const snapshotParts = Effect.fnUntraced(function* (
  record: object,
  field?: string,
  encode: (value: unknown) => unknown = (value) => value,
) {
  const arrays = Object.entries(record).filter((entry): entry is [string, ReadonlyArray<unknown>] =>
    Array.isArray(entry[1]),
  );
  const empty = { ...record, ...Object.fromEntries(arrays.map(([key]) => [key, []])) };
  const header = encode(empty);
  if (!Predicate.isObject(header)) return;
  const body = field === undefined ? header : header[field];
  if (!Predicate.isObject(body)) return;
  const parts = new Map<string, Array<string>>();
  let start = performance.now();
  for (const [key, rows] of arrays) {
    const json = ["["];
    for (let index = 0; index < rows.length; index += SNAPSHOT_BATCH_SIZE) {
      const batch = rows.slice(index, index + SNAPSHOT_BATCH_SIZE);
      let encoded: ReadonlyArray<unknown> = batch;
      if (field !== undefined) {
        const next = encode({ ...empty, [key]: batch });
        const slice = Predicate.isObject(next) ? next[field] : undefined;
        const result = Predicate.isObject(slice) ? slice[key] : undefined;
        if (!Array.isArray(result) || result.length !== batch.length) return;
        encoded = result;
      }
      if (index) json.push(",");
      // @effect-diagnostics-next-line preferSchemaOverJson:off -- Already in wire form. Strip only the array brackets.
      json.push(JSON.stringify(encoded).slice(1, -1));
      if (shouldYieldSnapshot(index + SNAPSHOT_BATCH_SIZE, start)) {
        yield* Effect.yieldNow;
        start = performance.now();
      }
    }
    json.push("]");
    parts.set(key, json);
  }
  const content = objectJson(body, parts);
  return field === undefined ? content : objectJson(header, new Map([[field, content]]));
});

export const snapshotJson = (record: object, field: string, encode: (value: unknown) => unknown) =>
  snapshotParts(record, field, encode).pipe(
    Effect.map((parts) => parts?.reduce((text, part) => text + part, "")),
  );

// HTTP compression takes bytes. Encoding one giant string would block again while Node
// flattens the string and makes a second copy in UTF-8.
export const snapshotBytes = Effect.fnUntraced(function* (
  record: object,
  field?: string,
  encode?: (value: unknown) => unknown,
) {
  const parts = yield* snapshotParts(record, field, encode);
  if (!parts) return;
  const sizes = yield* mapSnapshotRows(parts, (part) => Buffer.byteLength(part));
  const bytes = Buffer.alloc(sizes.reduce((sum, size) => sum + size, 0));
  let start = performance.now();
  let offset = 0;
  for (const part of parts) {
    offset += bytes.write(part, offset);
    if (performance.now() - start >= 3) {
      yield* Effect.yieldNow;
      start = performance.now();
    }
  }
  return bytes;
});
