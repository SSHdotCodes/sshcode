import * as NodePath from "@effect/platform-node/NodePath";
import { assert, describe, it } from "@effect/vitest";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Tracer from "effect/Tracer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  DEFAULT_SIGNAL_EXPORT,
  type TraceRecord,
  type TraceSink,
} from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";

import * as ServerConfig from "./config.ts";
import * as ServerLogger from "./serverLogger.ts";

const noopTraceSink: TraceSink = {
  filePath: "unused",
  push: () => {},
  flush: Effect.void,
  close: () => Effect.void,
};

const memoryTraceSink = () => {
  const records: Array<TraceRecord> = [];
  const sink: TraceSink = {
    filePath: "memory",
    push: (record) => {
      records.push(record);
    },
    flush: Effect.void,
    close: () => Effect.void,
  };
  return { records, sink };
};

interface ExportedRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** Answers every export with a 200 and keeps what was posted for assertions. */
const layerCollector = (requests: Array<ExportedRequest>) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        requests.push({
          url: request.url,
          headers: request.headers,
          body:
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
        });
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
      }),
    ),
  );

const layerConfig = (overrides: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const baseDir = path.join(NodeOS.tmpdir(), "t3-server-logger-test");
      const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
      return ServerConfig.make({
        logLevel: "Info",
        traceMinLevel: "Info",
        traceTimingEnabled: false,
        traceBatchWindowMs: 200,
        traceMaxBytes: 1024,
        traceMaxFiles: 1,
        otlpTracesUrl: undefined,
        otlpMetricsUrl: undefined,
        otlpLogsUrl: undefined,
        otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
        otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
        otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
        otelEnvironment: OtelEnvironment.none,
        cwd: baseDir,
        baseDir,
        ...derivedPaths,
        mode: "web",
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: false,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
        port: 0,
        host: undefined,
        desktopBootstrapToken: undefined,
        desktopTelemetryFd: undefined,
        desktopTelemetryControlFd: undefined,
        resourceMonitorPath: undefined,
        staticDir: undefined,
        devUrl: undefined,
        devAllowedOrigins: [],
        noBrowser: false,
        startupPresentation: "browser",
        ...overrides,
      });
    }),
  ).pipe(Layer.provide(NodePath.layer));

/**
 * Logs once with the server's own logger set installed, then reports what the
 * collector received. The export is asserted after the layer's scope closes,
 * which is where the exporter flushes whatever the interval did not.
 */
const logThrough = (overrides: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Effect.gen(function* () {
    const requests: Array<ExportedRequest> = [];
    yield* Effect.log("server logger under test").pipe(
      Effect.provide(
        ServerLogger.layer(noopTraceSink).pipe(
          Layer.provide(layerConfig(overrides)),
          Layer.provide(layerCollector(requests)),
        ),
      ),
    );
    return requests;
  });

/**
 * Logs inside a span so the tracer logger has somewhere to attach an event,
 * then reports both what the collector received and what landed on the span.
 */
const logInSpanThrough = (overrides: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Effect.gen(function* () {
    const requests: Array<ExportedRequest> = [];
    const spans: Array<Tracer.NativeSpan> = [];
    const layerTracer = Layer.succeed(
      Tracer.Tracer,
      Tracer.make({
        span: (spanOptions) => {
          const span = new Tracer.NativeSpan(spanOptions);
          spans.push(span);
          return span;
        },
      }),
    );
    yield* Effect.log("server logger under test").pipe(
      Effect.withSpan("server-logger-test"),
      Effect.provide(
        Layer.mergeAll(
          ServerLogger.layer(noopTraceSink).pipe(
            Layer.provide(layerConfig(overrides)),
            Layer.provide(layerCollector(requests)),
          ),
          layerTracer,
        ),
      ),
    );
    return { requests, spans };
  });

describe("ServerLoggerLive", () => {
  it.effect("a full disk under the service's log does not end the server", () =>
    Effect.gen(function* () {
      const others = process.stdout.listeners("error") as Array<(error: Error) => void>;
      yield* Effect.acquireRelease(
        Effect.sync(() => process.stdout.removeAllListeners("error")),
        () =>
          Effect.sync(() => {
            process.stdout.removeAllListeners("error");
            for (const listener of others) process.stdout.on("error", listener);
          }),
      );
      // How Node reports a write to the log's file that failed. Unheard, it throws.
      const full = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      assert.throws(() => process.stdout.emit("error", full), "no space left");
      yield* logThrough({});
      assert.doesNotThrow(() => process.stdout.emit("error", full));
    }),
  );

  it.effect("exports log records to the configured logs endpoint", () =>
    Effect.gen(function* () {
      const requests = yield* logThrough({
        otlpLogsUrl: "https://collector.example.com/v1/logs",
      });

      assert.lengthOf(requests, 1);
      const [request] = requests;
      assert.strictEqual(request?.url, "https://collector.example.com/v1/logs");
      assert.include(request?.body ?? "", "server logger under test");
      assert.include(request?.body ?? "", "t3code-server");
      assert.include(request?.body ?? "", "service.runtime");
    }),
  );

  it.effect("keeps its service name while OTEL resource attributes add dimensions", () =>
    Effect.gen(function* () {
      const requests = yield* logThrough({
        otlpLogsUrl: "https://collector.example.com/v1/logs",
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                OTEL_SERVICE_NAME: "renamed",
                OTEL_RESOURCE_ATTRIBUTES:
                  "service.name=renamed,service.namespace=renamed,deployment.environment.name=development",
              },
            }),
          ),
        ),
      );

      assert.lengthOf(requests, 1);
      const body = requests[0]?.body ?? "";
      assert.include(body, '"stringValue":"t3code-server"');
      assert.include(body, "deployment.environment.name");
      assert.include(body, '"key":"service.namespace","value":{"stringValue":"t3code"}');
      assert.notInclude(body, "renamed");
    }),
  );

  it.effect("stays off the network when no logs endpoint is configured", () =>
    Effect.gen(function* () {
      const requests = yield* logThrough({});

      assert.lengthOf(requests, 0);
    }),
  );

  it.effect("sends the headers and wire format the log signal asked for", () =>
    Effect.gen(function* () {
      const requests = yield* logThrough({
        otlpLogsUrl: "https://collector.example.com/v1/logs",
        otlpLogsExport: {
          ...DEFAULT_SIGNAL_EXPORT,
          protocol: "http/protobuf",
          headers: { "x-scope": "logs" },
        },
      });

      assert.lengthOf(requests, 1);
      assert.strictEqual(requests[0]?.headers["x-scope"], "logs");
      assert.strictEqual(requests[0]?.headers["content-type"], "application/x-protobuf");
    }),
  );

  it.effect("attaches log messages to the active span when no logs endpoint is configured", () =>
    Effect.gen(function* () {
      const { requests, spans } = yield* logInSpanThrough({});

      assert.lengthOf(requests, 0);
      assert.lengthOf(spans, 1);
      assert.deepEqual(
        spans[0]?.events.map(([name]) => name),
        ["server logger under test"],
      );
    }),
  );

  it.effect("stops duplicating messages onto the span once log records are exported", () =>
    Effect.gen(function* () {
      const { requests, spans } = yield* logInSpanThrough({
        otlpLogsUrl: "https://collector.example.com/v1/logs",
      });

      assert.lengthOf(requests, 1);
      assert.include(requests[0]?.body ?? "", "server logger under test");
      assert.lengthOf(spans, 1);
      assert.lengthOf(spans[0]?.events ?? [], 0);
    }),
  );
  it.effect("still writes an orphan warning to the trace sink while exporting logs", () =>
    Effect.gen(function* () {
      const requests: Array<ExportedRequest> = [];
      const trace = memoryTraceSink();
      yield* Effect.logWarning("orphan warning under test").pipe(
        Effect.provide(
          ServerLogger.layer(trace.sink).pipe(
            Layer.provide(layerConfig({ otlpLogsUrl: "https://collector.example.com/v1/logs" })),
            Layer.provide(layerCollector(requests)),
          ),
        ),
      );

      assert.lengthOf(requests, 1);
      assert.include(requests[0]?.body ?? "", "orphan warning under test");
      assert.deepEqual(
        trace.records.map((record) => [record.type, record.name]),
        [["log", "orphan warning under test"]],
      );
    }),
  );

  it.effect("prints errors without the keys and passwords they quote", () =>
    Effect.gen(function* () {
      const secret = "madeUp0123456789abcdefABCDEF";
      const printed: Array<string> = [];
      const print = (...args: ReadonlyArray<unknown>) => {
        printed.push(
          args.map((arg) => (typeof arg === "string" ? arg : NodeUtil.inspect(arg))).join(" "),
        );
      };
      const console: Console.Console = Object.create(globalThis.console, {
        log: { value: print },
        error: { value: print },
        group: { value: () => {} },
        groupEnd: { value: () => {} },
      });
      yield* Effect.logWarning(
        `Command failed: docker login -u me -p ${secret} registry`,
        { stderr: `could not connect to postgres://me:${secret}@db/app` },
        Cause.die(new Error(`git: the server refused ghp_${secret}`)),
      ).pipe(
        Effect.annotateLogs({
          header: `Authorization: Bearer ${secret}`,
          pairingUrl: "/pair#token=abc",
        }),
        Effect.andThen(
          Effect.logWarning(`invalid pairingUrl: could not parse Authorization: Bearer ${secret}`),
        ),
        Effect.provide(
          ServerLogger.layer(noopTraceSink).pipe(
            Layer.provide(layerConfig({})),
            Layer.provide(layerCollector([])),
          ),
        ),
        Effect.provideService(Console.Console, console),
      );

      const text = printed.join("\n");
      assert.notInclude(text, secret);
      assert.include(text, "docker login -u me -p [REDACTED] registry");
      assert.include(text, "postgres://me:[REDACTED]@db/app");
      assert.include(text, "git: the server refused [REDACTED]");
      assert.include(text, "Authorization: Bearer [REDACTED]");
      // The link is printed to be opened.
      assert.include(text, "/pair#token=abc");
    }),
  );
});
