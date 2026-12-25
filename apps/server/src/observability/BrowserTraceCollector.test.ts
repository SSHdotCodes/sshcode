import type { TraceRecord } from "@t3tools/shared/observability";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as BrowserTraceCollector from "./BrowserTraceCollector.ts";

it.effect("a batch the window sends again after a failed export is written once", () =>
  Effect.gen(function* () {
    const written: Array<string> = [];
    const collector = BrowserTraceCollector.make({
      filePath: "unused",
      push: (record: TraceRecord) => void written.push(record.spanId),
      flush: Effect.void,
      close: () => Effect.void,
    });
    const batch = (...spanIds: ReadonlyArray<string>) =>
      spanIds.map((spanId) => ({ traceId: "trace", spanId }) as TraceRecord);
    for (let attempt = 0; attempt < 4; attempt += 1) yield* collector.record(batch("a", "b"));
    yield* collector.record(batch("c"));
    yield* collector.record([]);
    assert.deepEqual(written, ["a", "b", "c"]);
  }),
);
