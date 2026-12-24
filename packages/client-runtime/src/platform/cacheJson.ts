import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

const WORK_SLICE_MS = 2;
const ROWS_PER_CHUNK = 16;

// Effect's own yield resumes through `setImmediate` where the host defines it and a
// zero-delay timer otherwise. React Native's `setImmediate` is a microtask shim, so
// nothing from the host runs before the fiber resumes. A timer yields on every host;
// a browser can pass a yield that its timer clamping and throttling do not slow.
export const yieldToHostTimer = Effect.callback<void>((resume) => {
  // @effect-diagnostics-next-line globalTimersInEffect:off - A host timer, not Effect.sleep, is the point.
  const timer = setTimeout(() => resume(Effect.void), 0);
  return Effect.sync(() => clearTimeout(timer));
});

/** Make one per save. Running it lets the host work once this save has used its slice. */
export const makeCheckpoint = (yieldToHost: Effect.Effect<void> = yieldToHostTimer) => {
  let startedMs: number | undefined;
  return Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    startedMs ??= now;
    if (now - startedMs < WORK_SLICE_MS) return;
    yield* yieldToHost;
    startedMs = yield* Clock.currentTimeMillis;
  });
};

/** The JSON text of an array of JSON texts. Added up, not joined: see `stringifyWith`. */
export function joinJsonRows(rows: Iterable<string>): string {
  let json = "";
  for (const row of rows) json += json === "" ? row : `,${row}`;
  return `[${json}]`;
}

/**
 * `JSON.stringify(value)` with some fields already given as JSON text. A field `value` has keeps
 * its place, and the others follow at the end.
 *
 * The text is added up rather than joined: a join copies the megabytes a fragment can hold, once
 * per level, while added strings share their parts until something reads the result.
 */
export function stringifyWith(value: object, fragments: Readonly<Record<string, string>>): string {
  let fields = "";
  for (const [key, field] of Object.entries({ ...value, ...fragments })) {
    const json = Object.hasOwn(fragments, key) ? fragments[key] : JSON.stringify(field);
    if (json === undefined) continue;
    if (fields !== "") fields += ",";
    fields += `${JSON.stringify(key)}:`;
    fields += json;
  }
  return `{${fields}}`;
}

/**
 * Encodes rows to the JSON text of their array. Rows are immutable, so each one's text is kept
 * for later saves: writing them again would hold up a phone for longer than a frame. Undefined
 * when the codec dropped a row, as nothing then says which text belongs to which row.
 */
export function makeRowsToJson() {
  const texts = new WeakMap<object, string>();
  return Effect.fnUntraced(function* <Row extends object>(
    rows: ReadonlyArray<Row>,
    encode: (rows: ReadonlyArray<Row>) => Effect.Effect<unknown, Schema.SchemaError>,
    checkpoint: Effect.Effect<void>,
  ) {
    for (let start = 0; start < rows.length; start += ROWS_PER_CHUNK) {
      // `Array.from` turns a hole into undefined, which the codec refuses; `filter` would skip it.
      const missing = Array.from(rows.slice(start, start + ROWS_PER_CHUNK)).filter(
        (row) => !texts.has(row),
      );
      if (missing.length === 0) continue;
      yield* checkpoint;
      // toCodecJson types its encoded output as Json even for an array codec.
      const encoded = (yield* encode(missing)) as ReadonlyArray<unknown>;
      if (encoded.length !== missing.length) return undefined;
      encoded.forEach((row, index) => texts.set(missing[index]!, JSON.stringify(row)));
    }
    return joinJsonRows(rows.map((row) => texts.get(row)!));
  });
}
