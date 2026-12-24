import { OrchestrationV2ThreadShellJson } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { joinJsonRows, stringifyWith, yieldToHostTimer } from "./cacheJson.ts";
import { StoredOrchestrationShellSnapshot } from "./orchestrationCache.ts";

const ROWS_PER_CHUNK = 32;

// Rows go through the canonical row codec in chunks. The envelope codec then
// validates and encodes everything else, and the rows' JSON text joins it at the end.
const encodeThreadChunk = Schema.encodeEffect(Schema.Array(OrchestrationV2ThreadShellJson));
const JsonText = Schema.String;
const encodeEnvelope = Schema.encodeEffect(
  StoredOrchestrationShellSnapshot.mapFields((fields) => ({
    ...fields,
    snapshot: fields.snapshot.mapFields((snapshotFields) => ({
      ...snapshotFields,
      threads: JsonText,
      archivedThreads: JsonText,
    })),
  })),
);

/**
 * Make an encoder for the shell cache payload that produces exactly what
 * `fromJsonString(StoredOrchestrationShellSnapshot)` would, yielding to the host
 * between bounded chunks of thread rows.
 *
 * Shell rows are immutable and the shell reducer keeps unchanged rows by
 * reference, so each encoder remembers the JSON text of rows it has already
 * encoded successfully and only works on new rows.
 *
 * `yieldToHost` defaults to a zero-delay timer.
 */
export function makeStoredShellSnapshotEncoder(
  options: { readonly yieldToHost?: Effect.Effect<void> } = {},
) {
  const yieldToHost = options.yieldToHost ?? yieldToHostTimer;
  const encodedRows = new WeakMap<OrchestrationV2ThreadShellJson, string>();

  return Effect.fnUntraced(function* (stored: typeof StoredOrchestrationShellSnapshot.Type) {
    let hasWorked = false;
    const yieldBetweenChunks = Effect.suspend(() => {
      if (hasWorked) return yieldToHost;
      hasWorked = true;
      return Effect.void;
    });
    const encodeMisses = (misses: ReadonlyArray<OrchestrationV2ThreadShellJson>) =>
      Effect.gen(function* () {
        yield* yieldBetweenChunks;
        const chunk = yield* encodeThreadChunk(misses);
        chunk.forEach((row, index) => encodedRows.set(misses[index]!, JSON.stringify(row)));
      });
    const encodeRows = (rows: ReadonlyArray<OrchestrationV2ThreadShellJson>) =>
      Effect.gen(function* () {
        let misses: Array<OrchestrationV2ThreadShellJson> = [];
        for (const row of rows) {
          if (encodedRows.has(row)) continue;
          misses.push(row);
          if (misses.length === ROWS_PER_CHUNK) {
            yield* encodeMisses(misses);
            misses = [];
          }
        }
        if (misses.length > 0) yield* encodeMisses(misses);
        return joinJsonRows(rows.map((row) => encodedRows.get(row)!));
      });

    const { snapshot } = stored;
    const threads = yield* encodeRows(snapshot.threads);
    const archivedThreads = yield* encodeRows(snapshot.archivedThreads);
    if (hasWorked) yield* yieldToHost;
    const envelope = yield* encodeEnvelope({
      ...stored,
      snapshot: { ...snapshot, threads, archivedThreads },
    });
    return stringifyWith(envelope, {
      snapshot: stringifyWith(envelope.snapshot, { threads, archivedThreads }),
    });
  });
}
