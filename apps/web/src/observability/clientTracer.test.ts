import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";
import { HttpClient, HttpClientResponse } from "effect/http";
import { OtlpExporter, OtlpSerialization, OtlpTracer } from "effect/observability";
import * as TestClock from "effect/testing/TestClock";

import { ROUTINE_CLIENT_TRACE_SPANS, filterRoutineSpans } from "./clientTracer";

function makeRecordingTracer() {
  const ended: Array<{
    readonly name: string;
    readonly spanId: string;
    readonly parentSpanId: string | undefined;
    readonly exit: Exit.Exit<unknown, unknown>;
    readonly durationNanos: bigint;
  }> = [];

  const tracer = Tracer.make({
    span(options) {
      const inner = new Tracer.NativeSpan(options);
      const originalEnd = inner.end.bind(inner);
      inner.end = (endTime, exit) => {
        originalEnd(endTime, exit);
        ended.push({
          name: inner.name,
          spanId: inner.spanId,
          parentSpanId: inner.parent._tag === "Some" ? inner.parent.value.spanId : undefined,
          exit,
          durationNanos: endTime - options.startTime,
        });
      };
      return inner;
    },
  });

  return { ended, tracer };
}

describe("filterRoutineSpans", () => {
  it.effect(
    "drops fast successful and interrupted routine spans, keeps failures and >=50ms spans",
    () =>
      Effect.gen(function* () {
        const { ended, tracer } = makeRecordingTracer();
        const filtered = filterRoutineSpans(tracer);
        const run = <A, E>(effect: Effect.Effect<A, E>) =>
          effect.pipe(Effect.provideService(Tracer.Tracer, filtered), Effect.exit);

        // Fast success on every routine wrapper span is dropped.
        for (const name of ROUTINE_CLIENT_TRACE_SPANS) {
          yield* run(Effect.void.pipe(Effect.withSpan(name)));
        }

        // Fast interrupt-only exit on a routine span is also dropped.
        const interrupted = yield* Effect.never.pipe(
          Effect.withSpan("EnvironmentRegistry.withLeaseLock"),
          Effect.provideService(Tracer.Tracer, filtered),
          Effect.forkChild,
        );
        yield* Fiber.interrupt(interrupted);

        // Fast Failure (typed error) on a routine span is kept.
        yield* run(Effect.fail("boom").pipe(Effect.withSpan("EnvironmentRpc.request")));

        // Fast Failure (defect) on a routine span is kept.
        yield* run(Effect.die("crash").pipe(Effect.withSpan("EnvironmentRegistry.run")));

        // Slow (>= 50 ms) successful routine span is kept.
        const slowSuccess = yield* Effect.sleep("50 millis").pipe(
          Effect.withSpan("EnvironmentThreadState.applyItems"),
          Effect.provideService(Tracer.Tracer, filtered),
          Effect.forkChild,
        );
        yield* TestClock.adjust("50 millis");
        yield* Fiber.join(slowSuccess);

        // Slow (>= 50 ms) interrupted routine span is kept.
        const slowInterrupt = yield* Effect.never.pipe(
          Effect.withSpan("EnvironmentShellState.applyItems"),
          Effect.provideService(Tracer.Tracer, filtered),
          Effect.forkChild,
        );
        yield* TestClock.adjust("50 millis");
        yield* Fiber.interrupt(slowInterrupt);

        // Non-routine fast success is always kept.
        yield* run(Effect.void.pipe(Effect.withSpan("web.chat.switch")));

        expect(ended.map((entry) => entry.name)).toEqual([
          "EnvironmentRpc.request",
          "EnvironmentRegistry.run",
          "EnvironmentThreadState.applyItems",
          "EnvironmentShellState.applyItems",
          "web.chat.switch",
        ]);
        expect(
          Exit.isFailure(ended[0]!.exit) && !Cause.hasInterruptsOnly(ended[0]!.exit.cause),
        ).toBe(true);
        expect(
          Exit.isFailure(ended[1]!.exit) && !Cause.hasInterruptsOnly(ended[1]!.exit.cause),
        ).toBe(true);
        expect(Exit.isSuccess(ended[2]!.exit)).toBe(true);
        expect(ended[2]!.durationNanos).toBeGreaterThanOrEqual(50_000_000n);
        expect(
          Exit.isFailure(ended[3]!.exit) && Cause.hasInterruptsOnly(ended[3]!.exit.cause),
        ).toBe(true);
      }),
  );

  it.effect("preserves parent-child spanId linkage when a routine span is kept", () =>
    Effect.gen(function* () {
      const { ended, tracer } = makeRecordingTracer();
      const filtered = filterRoutineSpans(tracer);

      const child = Effect.fail("rpc-error").pipe(Effect.withSpan("orchestration.dispatchCommand"));
      const parent = child.pipe(Effect.withSpan("EnvironmentRpc.request"));
      yield* parent.pipe(Effect.provideService(Tracer.Tracer, filtered), Effect.exit);

      const childRecord = ended.find((entry) => entry.name === "orchestration.dispatchCommand");
      const parentRecord = ended.find((entry) => entry.name === "EnvironmentRpc.request");
      expect(parentRecord).toBeDefined();
      expect(childRecord?.parentSpanId).toBe(parentRecord?.spanId);
    }),
  );

  it.effect("keeps a fast routine ancestor of any kept span so exported parent ids resolve", () =>
    Effect.gen(function* () {
      const { ended, tracer } = makeRecordingTracer();
      const filtered = filterRoutineSpans(tracer);
      const run = <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(Effect.provideService(Tracer.Tracer, filtered), Effect.exit);

      // RpcClient spans are not routine, so each one is exported under its
      // fast, successful EnvironmentRpc.request parent.
      yield* run(
        Effect.void.pipe(
          Effect.withSpan("RpcClient.orchestration.dispatchCommand"),
          Effect.withSpan("EnvironmentRpc.request"),
          Effect.withSpan("EnvironmentRegistry.run"),
        ),
      );
      // A routine-only tree stays dropped.
      yield* run(
        Effect.void.pipe(
          Effect.withSpan("EnvironmentRpc.authorize"),
          Effect.withSpan("EnvironmentRegistry.getEntry"),
        ),
      );
      // A caught child failure keeps the routine span around it.
      yield* run(
        Effect.fail("handled").pipe(
          Effect.withSpan("EnvironmentRegistry.acquireSupervisor"),
          Effect.ignore,
          Effect.withSpan("EnvironmentRegistry.withLeaseLock"),
        ),
      );

      const exportedIds = new Set(ended.map((entry) => entry.spanId));
      expect(ended.map((entry) => entry.name).toSorted()).toEqual([
        "EnvironmentRegistry.acquireSupervisor",
        "EnvironmentRegistry.run",
        "EnvironmentRegistry.withLeaseLock",
        "EnvironmentRpc.request",
        "RpcClient.orchestration.dispatchCommand",
      ]);
      for (const entry of ended) {
        if (entry.parentSpanId !== undefined) expect(exportedIds).toContain(entry.parentSpanId);
      }
    }),
  );

  it.effect("sends nothing for what an open window asks by itself, unless it logs or fails", () =>
    Effect.gen(function* () {
      const { ended, tracer } = makeRecordingTracer();
      const filtered = filterRoutineSpans(tracer);
      const ask = <A, E>(name: string, reply: Effect.Effect<A, E>) =>
        reply.pipe(
          Effect.withSpan(name),
          Effect.withSpan("EnvironmentRpc.request"),
          Effect.withSpan("EnvironmentRegistry.run"),
          Effect.provideService(Tracer.Tracer, filtered),
          Effect.exit,
        );

      // Ten quiet minutes.
      for (let second = 0; second < 600; second += 5) {
        if (second % 25 === 0) {
          yield* ask("server.reportClientActivity", Effect.void).pipe(
            Effect.withSpan("web.backgroundActivity.reportEnvironment"),
            Effect.withSpan("web.backgroundActivity.report"),
            Effect.provideService(Tracer.Tracer, filtered),
          );
        }
        yield* TestClock.adjust("5 seconds");
      }
      expect(ended).toEqual([]);

      yield* ask("server.reportClientActivity", Effect.fail("offline"));
      yield* ask(
        "server.reportClientActivity",
        Effect.tap(Effect.currentSpan, (span) => Effect.sync(() => span.event("Asked again", 0n))),
      );
      expect(ended.map((span) => span.name).filter((name) => name.startsWith("server."))).toEqual([
        "server.reportClientActivity",
        "server.reportClientActivity",
      ]);
    }),
  );

  it.effect("stops dropped routine spans from reaching the OTLP HTTP exporter", () =>
    Effect.gen(function* () {
      const payloads: Array<OtlpTracer.TraceData> = [];
      const httpClient = HttpClient.make((request) =>
        Effect.sync(() => {
          if (request.body._tag === "Uint8Array") {
            const parsed = JSON.parse(
              new TextDecoder().decode(request.body.body),
            ) as OtlpTracer.TraceData;
            payloads.push(parsed);
          }
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
        }),
      );

      const scope = yield* Scope.make();
      const otlpTracer = yield* OtlpTracer.make({
        url: "http://localhost:3773/api/observability/v1/traces",
        exportInterval: "10 seconds",
        resource: { serviceName: "t3code-web" },
      }).pipe(
        Scope.provide(scope),
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HttpClient.HttpClient, httpClient),
            OtlpExporter.layerFlusher,
            OtlpSerialization.layerJson,
          ),
        ),
      );

      const filtered = filterRoutineSpans(otlpTracer);

      yield* Effect.void.pipe(
        Effect.withSpan("EnvironmentRegistry.getEntry"),
        Effect.provideService(Tracer.Tracer, filtered),
      );
      yield* Effect.fail("denied").pipe(
        Effect.withSpan("EnvironmentRpc.authorize"),
        Effect.provideService(Tracer.Tracer, filtered),
        Effect.exit,
      );
      yield* Effect.void.pipe(
        Effect.withSpan("web.connectionStorage.loadCatalog"),
        Effect.provideService(Tracer.Tracer, filtered),
      );

      yield* Scope.close(scope, Exit.void);

      const exportedNames = payloads.flatMap((payload) =>
        payload.resourceSpans.flatMap((resource) =>
          resource.scopeSpans.flatMap((scopeSpan) => scopeSpan.spans.map((span) => span.name)),
        ),
      );
      expect(exportedNames).toEqual([
        "EnvironmentRpc.authorize",
        "web.connectionStorage.loadCatalog",
      ]);
    }),
  );
});
