import * as HostProcess from "@t3tools/shared/HostProcess";
import * as HttpObservability from "@t3tools/shared/httpObservability";
import { makeLocalFileTracer, makeTraceSink } from "@t3tools/shared/observability";
import * as SharedObservability from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";
import * as OtlpExporter from "effect/observability/OtlpExporter";
import * as OtlpMetrics from "effect/observability/OtlpMetrics";
import * as OtlpTracer from "effect/observability/OtlpTracer";
import * as Statement from "effect/sql/Statement";

import * as ServerConfig from "../config.ts";
import * as ResourceAttribution from "../resourceTelemetry/ResourceAttribution.ts";
import * as ServerLogger from "../serverLogger.ts";
import * as BrowserTraceCollector from "./BrowserTraceCollector.ts";

/**
 * Spans the trace file keeps only when they fail or take 50 ms or more. Fast
 * successful ones were about two thirds of the file, which then held barely
 * an hour of history.
 */
export const ROUTINE_TRACE_SPANS: ReadonlySet<string> = new Set([
  "sqlite",
  "sql.transaction",
  "orchestrationV2.EventSink.write",
  "orchestrationV2.EventSink.writeBatch",
  "orchestrationV2.EventSink.waitForTurn",
  "HarnessDefaultsService.check",
  "WorkspacePaths.resolveRelativePathWithinRoot",
  "ProjectFaviconResolver.findExistingFile",
  "ProjectFaviconResolver.findIconFromSource",
  "ProjectFaviconResolver.resolvePath",
  "AgentAwarenessRelay.publishThread",
  "ws.orchestrationV2.readSharedThreadShell",
  "ws.orchestrationV2.readChangedShellsTogether",
  "ws.orchestrationV2.projectShellItems",
  "ProjectionStore.readShellSnapshotRows",
  "ProjectionStore.readShellBoxes",
  "ProjectionStore.decodeShellSnapshot",
  "makeLiveStreamBudget",
  "ThreadSettlementServiceV2.settleThread",
  "ThreadSettlementServiceV2.pullRequestFor",
  "ServerSecretStore.get",
  "OrchestrationEventStore.rowToV2StoredEvent",
  "ThreadLiveEventCoalescer.offerAll",
  "ThreadLiveEventCoalescer.flushPending",
  "ThreadLiveEventCoalescer.cancelWindow",
  "EnvironmentThreadState.applyEventsLocked",
  "EnvironmentThreadState.applyItems",
  "CodexAdapterV2.completeProviderRetry",
  // Looks for due work every few seconds, also on a computer nobody uses. Written
  // down, they alone kept the disk busy all day.
  "SignInRecoveryWorker.sweep",
  "SignInRecoveryWorker.tryLoginAgain",
  "MediaLimitRecoveryWorker.sweep",
  "UsageLimitRecoveryWorker.sweep",
  "ProviderRetryWorker.sweep",
  "DelegatedTaskReconcileWorker.sweep",
  "ProjectionStore.getLimitRecoveryCandidates",
  "ProjectionStore.getSignedOutStops",
  "ScheduledTaskService.runDueTasks",
  "ScheduledTaskService.realignNextRuns",
  "ScheduledTaskService.listDueTasks",
]);
export const ROUTINE_TRACE_SPAN_MIN_DURATION_MS = 50;

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;

    const traces = config.otlpTracesExport;
    const metrics = config.otlpMetricsExport;
    // The trace serializer stays in the returned context because the browser
    // trace forwarder exports on the same signal.
    const layerSerialization = SharedObservability.layerOtlpSerialization(traces.protocol);
    const resource = ServerConfig.otlpResource(config, yield* HostProcess.Hostname);
    const attribution = yield* ResourceAttribution.ResourceAttribution;
    // One sink owns the trace file. Completed spans, browser spans and orphaned
    // log records all append through it so rotation and size caps apply once.
    const traceSink = yield* makeTraceSink({
      filePath: config.serverTracePath,
      maxBytes: config.traceMaxBytes,
      maxFiles: config.traceMaxFiles,
      batchWindowMs: config.traceBatchWindowMs,
      onFlush: (stats) =>
        attribution.record({
          component: "server-trace",
          operation: "append",
          logicalWriteBytes: stats.logicalWriteBytes,
          count: stats.count,
          durationMs: stats.durationMs,
        }),
    });

    const layerTraceReferences = Layer.mergeAll(
      Layer.succeed(Tracer.MinimumTraceLevel, config.traceMinLevel),
      Layer.succeed(References.TracerTimingEnabled, config.traceTimingEnabled),
      // Keeps each SQL statement's span current while it waits for a connection,
      // so the client can record the lock wait on it.
      Layer.succeed(Statement.SpanPropagationEnabled, true),
      HttpObservability.layer,
    );

    const layerTracer = Layer.unwrap(
      Effect.gen(function* () {
        const delegate =
          config.otlpTracesUrl === undefined
            ? undefined
            : yield* OtlpTracer.make({
                url: config.otlpTracesUrl,
                exportInterval: `${traces.exportIntervalMs} millis`,
                headers: traces.headers,
                resource,
              });

        const tracer = yield* makeLocalFileTracer({
          filePath: config.serverTracePath,
          maxBytes: config.traceMaxBytes,
          maxFiles: config.traceMaxFiles,
          batchWindowMs: config.traceBatchWindowMs,
          sink: traceSink,
          ...(delegate ? { delegate } : {}),
          routineSpanNames: ROUTINE_TRACE_SPANS,
          routineSpanMinDurationMs: ROUTINE_TRACE_SPAN_MIN_DURATION_MS,
        });

        return Layer.mergeAll(
          Layer.succeed(Tracer.Tracer, tracer),
          BrowserTraceCollector.layer(traceSink),
        );
      }),
    ).pipe(Layer.provide(OtlpExporter.layerFlusher), Layer.provideMerge(layerSerialization));

    const metricsLayer =
      config.otlpMetricsUrl === undefined
        ? Layer.empty
        : OtlpMetrics.layer({
            url: config.otlpMetricsUrl,
            exportInterval: `${metrics.exportIntervalMs} millis`,
            headers: metrics.headers,
            resource,
          }).pipe(Layer.provide(SharedObservability.layerOtlpSerialization(metrics.protocol)));

    // Logged once the server's loggers are installed, so the warnings use them.
    const layerOtelWarnings = Layer.effectDiscard(
      Effect.forEach(config.otelEnvironment.warnings, (warning) => Effect.logWarning(warning)),
    );

    return layerOtelWarnings.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          ServerLogger.layer(traceSink),
          layerTraceReferences,
          layerTracer,
          metricsLayer,
        ),
      ),
      Layer.provide(
        OtelEnvironment.layerResourceAttributes(config.otelEnvironment.resourceAttributes),
      ),
    );
  }),
);
