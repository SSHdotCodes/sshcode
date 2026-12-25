import type { TraceRecord, TraceSink } from "@t3tools/shared/observability";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class BrowserTraceCollector extends Context.Service<
  BrowserTraceCollector,
  {
    readonly record: (records: ReadonlyArray<TraceRecord>) => Effect.Effect<void>;
  }
>()("t3/observability/BrowserTraceCollector") {}

const RECENT_BATCHES = 100;

/**
 * A window sends a batch again when its answer was an error or got lost, so one that
 * starts with the same span is written only the first time.
 *
 * @public Service construction is part of the canonical Effect module API.
 */
export const make = (sink: TraceSink): BrowserTraceCollector["Service"] => {
  const recentBatches = new Set<string>();
  return BrowserTraceCollector.of({
    record: (records) =>
      Effect.sync(() => {
        const first = records[0];
        if (first === undefined) return;
        const batch = `${first.traceId}:${first.spanId}`;
        if (recentBatches.has(batch)) return;
        recentBatches.add(batch);
        for (const oldest of recentBatches) {
          if (recentBatches.size <= RECENT_BATCHES) break;
          recentBatches.delete(oldest);
        }
        for (const record of records) {
          sink.push(record);
        }
      }),
  });
};

export const layer = (sink: TraceSink) => Layer.succeed(BrowserTraceCollector, make(sink));
