import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { Tool, Toolkit } from "effect/ai";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { redactHttpTelemetry } from "./httpObservability.ts";
import * as NodeSqliteClient from "./nodeSqliteClient.ts";
import { vi } from "vite-plus/test";

import {
  causeErrorTag,
  compactTraceAttributes,
  decodeOtlpTraceRecords,
  errorTag,
  makeLocalFileTracer,
  makeTraceLogLogger,
  makeTraceSink,
  type EffectTraceRecord,
  type TraceRecord,
  type TraceSinkFlushStats,
  OtlpHeadersFromString,
  truncateTraceAttributes,
} from "./observability.ts";

describe("errorTag", () => {
  it("reports structural tags without retaining arbitrary values", () => {
    assert.equal(errorTag({ _tag: "AcpRequestError" }), "AcpRequestError");
    assert.equal(errorTag(new TypeError("secret-token-value")), "TypeError");
    assert.equal(errorTag({ _tag: "secret token value" }), "TaggedError");
  });
});

describe("causeErrorTag", () => {
  it("reports the tagged failure value instead of the Cause reason wrapper", () => {
    assert.equal(
      causeErrorTag(Cause.fail({ _tag: "ServerAuthInvalidCredentialError" })),
      "ServerAuthInvalidCredentialError",
    );
  });

  it("reports structural cause kinds when no typed failure exists", () => {
    assert.equal(causeErrorTag(Cause.die(new Error("unexpected"))), "Die");
    assert.equal(causeErrorTag(Cause.interrupt()), "Interrupt");
  });
});

const TraceRecordLine = Schema.Struct({
  type: Schema.optional(Schema.String),
  level: Schema.optional(Schema.String),
  name: Schema.String,
  traceId: Schema.optional(Schema.String),
  spanId: Schema.String,
  kind: Schema.optional(Schema.String),
  sampled: Schema.optional(Schema.Boolean),
  startTimeUnixNano: Schema.optional(Schema.String),
  endTimeUnixNano: Schema.optional(Schema.String),
  durationMs: Schema.optional(Schema.Finite),
  parentSpanId: Schema.optional(Schema.String),
  attributes: Schema.Record(Schema.String, Schema.Unknown),
  events: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      attributes: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
  exit: Schema.optional(
    Schema.Struct({
      _tag: Schema.String,
    }),
  ),
});

const decodeTraceRecordLine = Schema.decodeUnknownSync(Schema.fromJsonString(TraceRecordLine));

const makeRecord = (name: string, suffix = ""): TraceRecord => ({
  type: "effect-span",
  name,
  traceId: `trace-${name}-${suffix}`,
  spanId: `span-${name}-${suffix}`,
  sampled: true,
  kind: "internal",
  startTimeUnixNano: "1",
  endTimeUnixNano: "2",
  durationMs: 1,
  attributes: {
    payload: suffix,
  },
  events: [],
  links: [],
  exit: {
    _tag: "Success",
  },
});

const readTraceRecords = Effect.fn("readTraceRecords")(function* (tracePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return (yield* fileSystem.readFileString(tracePath))
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => decodeTraceRecordLine(line));
});

const layerTest = (tracePath: string) =>
  Layer.mergeAll(
    Layer.effect(
      Tracer.Tracer,
      makeLocalFileTracer({
        filePath: tracePath,
        maxBytes: 1024 * 1024,
        maxFiles: 2,
        batchWindowMs: 10_000,
      }),
    ),
    Logger.layer([Logger.tracerLogger], { mergeWithExisting: false }),
    Layer.succeed(References.MinimumLogLevel, "Info"),
  );

const layerLogTest = (tracePath: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const sink = yield* makeTraceSink({
        filePath: tracePath,
        maxBytes: 1024 * 1024,
        maxFiles: 2,
        batchWindowMs: 10_000,
      });
      const tracer = yield* makeLocalFileTracer({
        filePath: tracePath,
        maxBytes: 1024 * 1024,
        maxFiles: 2,
        batchWindowMs: 10_000,
        sink,
      });
      return Layer.mergeAll(
        Layer.succeed(Tracer.Tracer, tracer),
        Logger.layer([Logger.tracerLogger, makeTraceLogLogger(sink)], {
          mergeWithExisting: false,
        }),
        Layer.succeed(References.MinimumLogLevel, "Info"),
      );
    }),
  );

const nodeServicesIt = it.layer(NodeServices.layer);

describe("truncateTraceAttributes", () => {
  it("clamps oversized strings at any depth without mutating the input", () => {
    const stack = "s".repeat(2_000);
    const attributes = {
      "db.query.text": "q".repeat(2_000),
      short: "ok",
      error: { name: "Error", stack, nested: ["a".repeat(2_000)] },
    };
    const truncated = truncateTraceAttributes(attributes);

    assert.equal((truncated["db.query.text"] as string).length, 200 + "…[truncated]".length);
    assert.equal(truncated["short"], "ok");
    const error = truncated["error"] as { stack: string; nested: Array<string> };
    assert.equal(error.stack.length, 500 + "…[truncated]".length);
    assert.equal(error.nested[0]?.length, 500 + "…[truncated]".length);
    // Input is untouched: the live span's attributes are shared.
    assert.equal(attributes.error.stack, stack);
  });

  it.each([
    ["a pair straddling the limit", "q".repeat(199)],
    ["a pair ending at the limit", `${"q".repeat(198)}😀`],
  ])("never splits a surrogate pair with %s", (_, head) => {
    const nestedHead = `${"n".repeat(300)}${head}`;
    const truncated = truncateTraceAttributes({
      "db.query.text": `${head}😀${"x".repeat(1_000)}`,
      error: { stack: `${nestedHead}😀${"x".repeat(1_000)}` },
    });

    const query = truncated["db.query.text"] as string;
    const stack = (truncated["error"] as { stack: string }).stack;
    assert.equal(query, `${head}…[truncated]`);
    assert.equal(stack, `${nestedHead}…[truncated]`);
    assert.isTrue(query.isWellFormed());
    assert.isTrue(stack.isWellFormed());
  });

  it("returns the same reference when nothing exceeds the limits", () => {
    const attributes = { short: "ok", nested: { fine: "also ok" } };
    assert.equal(truncateTraceAttributes(attributes), attributes);
  });
});

describe("decodeOtlpTraceRecords", () => {
  it("clamps oversized renderer span and event attributes", () => {
    const long = "x".repeat(2_000);
    const clamped = `${"x".repeat(500)}…[truncated]`;
    const [record] = decodeOtlpTraceRecords({
      resourceSpans: [
        {
          resource: { attributes: [], droppedAttributesCount: 0 },
          scopeSpans: [
            {
              scope: { name: "effect" },
              spans: [
                {
                  traceId: "11111111111111111111111111111111",
                  spanId: "2222222222222222",
                  parentSpanId: undefined,
                  name: "client.span",
                  kind: 1,
                  startTimeUnixNano: "1000000",
                  endTimeUnixNano: "2000000",
                  attributes: [{ key: "payload", value: { stringValue: long } }],
                  droppedAttributesCount: 0,
                  events: [
                    {
                      name: "log",
                      timeUnixNano: "1500000",
                      attributes: [{ key: "effect.cause", value: { stringValue: long } }],
                      droppedAttributesCount: 0,
                    },
                  ],
                  droppedEventsCount: 0,
                  status: { code: 1 },
                  links: [],
                  droppedLinksCount: 0,
                },
              ],
            },
          ],
        },
      ],
    });

    assert.equal(record?.attributes["payload"], clamped);
    assert.equal(record?.events[0]?.attributes["effect.cause"], clamped);
  });
});

describe("observability", () => {
  it("redacts renderer OTLP URL attributes before export", () => {
    const payload = {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  attributes: [
                    {
                      key: "url.full",
                      value: { stringValue: "/api/assets/asset-secret/file?token=query-secret" },
                    },
                    {
                      key: "url.query",
                      value: { stringValue: "wsTicket=ticket-secret&width=100" },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const redacted = redactHttpTelemetry(payload);
    expect(JSON.stringify(redacted)).not.toContain("-secret");
    expect(JSON.stringify(redacted)).toContain("width=100");
    expect(JSON.stringify(payload)).toContain("ticket-secret");
  });
  it.effect("redacts capability paths, socket tickets and outgoing signatures before tracing", () =>
    Effect.gen(function* () {
      const records: EffectTraceRecord[] = [];
      const delegates: Tracer.NativeSpan[] = [];
      const tracer = yield* makeLocalFileTracer({
        filePath: "unused",
        maxBytes: 1024,
        maxFiles: 1,
        batchWindowMs: 100,
        sink: {
          filePath: "unused",
          push: (record) => {
            if (record.type === "effect-span") records.push(record);
          },
          flush: Effect.void,
          close: () => Effect.void,
        },
        delegate: Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            delegates.push(span);
            return span;
          },
        }),
      });
      const urls = [
        "/api/assets/asset-secret/image.png",
        "/api/attachments/upload/upload-secret",
        "/ws?wsTicket=ticket-secret&orchestrationProtocol=2",
        "https://store.test/file?X-Amz-Signature=signature-secret&X-Amz-Credential=credential-secret",
        "https://store.test/file?%74oken=token-secret&sig=sig-secret",
        "/api/hooks/task-id/hook-secret",
        "/api/debug-log/session/debug-secret",
        "/ws?dpop=proof-secret",
        "https://app.test/pair?next=1#token=hash-secret",
        "/pair#token=relative-hash-secret",
        "https://hooks.slack.com/services/T0/B0/slack-secret",
        "hooks.slack.com/services/T0/B0/bare-slack-secret",
        "https://api.telegram.org/bot1:telegram-secret/sendMessage",
        "api.telegram.org/bot1:bare-telegram-secret/sendMessage",
        "postgres://me:database-secret@db/app",
        "https://store.test/?passwd=password-secret",
      ];
      yield* Effect.gen(function* () {
        const span = yield* Effect.currentSpan;
        for (const [index, url] of urls.entries()) {
          span.attribute(`url.${index}`, url);
          span.event("request", 0n, { "url.full": url });
        }
        span.attribute("url.query", "wsTicket=query-secret&width=100");
      }).pipe(Effect.withSpan("request"), Effect.provideService(Tracer.Tracer, tracer));
      yield* Effect.die(new Error("https://store.test/file?sig=failure-secret")).pipe(
        Effect.withSpan("failed-request"),
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.ignoreCause,
      );
      expect(JSON.stringify(records)).not.toContain("-secret");
      for (const span of delegates) {
        expect(JSON.stringify([...span.attributes])).not.toContain("-secret");
        expect(
          JSON.stringify(span.events, (_, value) =>
            typeof value === "bigint" ? String(value) : value,
          ),
        ).not.toContain("-secret");
      }
      expect(records[0]?.attributes["url.query"]).toBe("wsTicket=[REDACTED]&width=100");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
  it.effect(
    "preserves successful results without retaining them in sampled or unsampled spans",
    () =>
      Effect.gen(function* () {
        for (const sampled of [true, false]) {
          const delegates: Array<Tracer.Span> = [];
          const records: Array<EffectTraceRecord> = [];
          const tracer = yield* makeLocalFileTracer({
            filePath: "unused",
            maxBytes: 1024,
            maxFiles: 1,
            batchWindowMs: 10_000,
            sink: {
              filePath: "unused",
              push: (record) => {
                if (record.type === "effect-span") records.push(record);
              },
              flush: Effect.void,
              close: () => Effect.void,
            },
            delegate: Tracer.make({
              span: (options) => {
                const span = new Tracer.NativeSpan({ ...options, sampled });
                delegates.push(span);
                return span;
              },
            }),
          });
          const payload = { turnItems: [{ output: [{ text: "synthetic-result" }] }] };
          let span: Tracer.Span | undefined;
          const result = yield* Effect.gen(function* () {
            span = yield* Effect.currentSpan;
            return payload;
          }).pipe(
            Effect.withSpan("read-thread-projection"),
            Effect.provideService(Tracer.Tracer, tracer),
          );
          assert.strictEqual(result, payload);
          assert.isDefined(span);
          for (const completed of [span!, ...delegates]) {
            assert.equal(completed.status._tag, "Ended");
            if (completed.status._tag === "Ended") {
              assert.deepStrictEqual(completed.status.exit, Exit.void);
            }
          }
          assert.deepStrictEqual(
            records.map((record) => record.exit),
            sampled ? [{ _tag: "Success" }] : [],
          );
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("writes tool argument names but never their values to the trace file", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // A unique synthetic canary, passed the way an agent passes typed text.
        const canary = `canary-${yield* (yield* Crypto.Crypto).randomUUIDv4()}`;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-tools-" });
        const tracePath = path.join(tempDir, "server.trace.ndjson");
        const sink = yield* makeTraceSink({
          filePath: tracePath,
          maxBytes: 1_000_000,
          maxFiles: 1,
          batchWindowMs: 10_000,
        });
        const exported: Array<Tracer.NativeSpan> = [];
        const tracer = yield* makeLocalFileTracer({
          filePath: tracePath,
          maxBytes: 1_000_000,
          maxFiles: 1,
          batchWindowMs: 10_000,
          sink,
          delegate: Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              exported.push(span);
              return span;
            },
          }),
        });
        const traced = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.withSpan(name), Effect.provideService(Tracer.Tracer, tracer));
        const toolkit = Toolkit.make(
          Tool.make("preview_act", {
            parameters: Schema.Struct({ action: Schema.String, text: Schema.String }),
            success: Schema.String,
          }),
        );
        const built = yield* toolkit.pipe(
          Effect.provide(toolkit.toLayer({ preview_act: () => Effect.succeed("typed") })),
        );
        yield* traced(
          "McpServer.tools/call",
          built
            .handle("preview_act", { action: "type", text: canary })
            .pipe(Effect.flatMap(Stream.runDrain)),
        );
        // Arguments that are not a plain object, or whose names could carry text.
        for (const parameters of [canary, [canary], { [`${canary} key`]: 1 }]) {
          yield* traced("tool", Effect.annotateCurrentSpan({ tool: "preview_act", parameters }));
        }
        yield* sink.flush;

        const written = yield* fileSystem.readFileString(tracePath);
        const shared = JSON.stringify(exported.map((span) => [...span.attributes]));
        for (let at = 0; at + 12 <= canary.length; at++) {
          expect(written).not.toContain(canary.slice(at, at + 12));
          expect(shared).not.toContain(canary.slice(at, at + 12));
        }
        const records = (yield* readTraceRecords(tracePath)).filter(
          (record): record is EffectTraceRecord => record.type === "effect-span",
        );
        assert.deepStrictEqual(
          records.map((record) => [
            record.name,
            record.attributes.tool,
            record.attributes.parameters,
          ]),
          [
            ["McpServer.tools/call", "preview_act", { action: "[redacted]", text: "[redacted]" }],
            ["tool", "preview_act", "[redacted]"],
            ["tool", "preview_act", "[redacted]"],
            ["tool", "preview_act", "[redacted]"],
          ],
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("writes routine spans only when they fail, run slow or carry a log line", () =>
    Effect.gen(function* () {
      const records: Array<EffectTraceRecord> = [];
      const tracer = yield* makeLocalFileTracer({
        filePath: "unused",
        maxBytes: 1024,
        maxFiles: 1,
        batchWindowMs: 10_000,
        sink: {
          filePath: "unused",
          push: (record) => {
            if (record.type === "effect-span") records.push(record);
          },
          flush: Effect.void,
          close: () => Effect.void,
        },
        routineSpanNames: new Set(["sqlite"]),
        routineSpanMinDurationMs: 50,
      });
      const run = <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(Effect.provideService(Tracer.Tracer, tracer), Effect.exit);

      yield* run(Effect.void.pipe(Effect.withSpan("sqlite")));
      yield* run(Effect.fail("locked").pipe(Effect.withSpan("sqlite")));
      const slow = yield* run(Effect.sleep("60 millis").pipe(Effect.withSpan("sqlite")));
      yield* run(Effect.void.pipe(Effect.withSpan("EventSink.write")));
      yield* run(
        Effect.currentSpan.pipe(
          Effect.tap((span) => Effect.sync(() => span.event("Resumed a chat", 0n))),
          Effect.withSpan("sqlite"),
        ),
      );

      assert.isTrue(Exit.isSuccess(slow));
      assert.deepStrictEqual(
        records.map((record) => [record.name, record.exit._tag]),
        [
          ["sqlite", "Failure"],
          ["sqlite", "Success"],
          ["EventSink.write", "Success"],
          ["sqlite", "Success"],
        ],
      );
      assert.deepStrictEqual(
        records.at(-1)?.events.map((event) => event.name),
        ["Resumed a chat"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a quick SQL transaction is routine although its span marks the commit", () =>
    Effect.gen(function* () {
      const records: Array<EffectTraceRecord> = [];
      const tracer = yield* makeLocalFileTracer({
        filePath: "unused",
        maxBytes: 1024,
        maxFiles: 1,
        batchWindowMs: 10_000,
        sink: {
          filePath: "unused",
          push: (record) => {
            if (record.type === "effect-span") records.push(record);
          },
          flush: Effect.void,
          close: () => Effect.void,
        },
        routineSpanNames: new Set(["sql.transaction", "sqlite"]),
        routineSpanMinDurationMs: 60_000,
      });
      const sql = yield* SqlClient.SqlClient;
      const logged = sql.withTransaction(
        Effect.currentSpan.pipe(Effect.tap(() => Effect.logInfo("Moved a chat"))),
      );
      yield* sql.withTransaction(sql`SELECT 1`).pipe(Effect.provideService(Tracer.Tracer, tracer));
      assert.deepStrictEqual(records, []);

      yield* logged.pipe(
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.provideService(Logger.CurrentLoggers, new Set([Logger.tracerLogger])),
      );
      assert.deepStrictEqual(
        records.map((record) => record.events.map((event) => event.name)),
        [["Moved a chat", "effect.sql.transaction.commit"]],
      );
    }).pipe(
      Effect.provide(
        Layer.merge(NodeServices.layer, NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  );

  it.effect("preserves failure and interruption causes in spans and exported traces", () =>
    Effect.gen(function* () {
      for (const cause of [Cause.fail({ _tag: "SyntheticFailure" }), Cause.interrupt()]) {
        const delegates: Array<Tracer.Span> = [];
        const records: Array<EffectTraceRecord> = [];
        const tracer = yield* makeLocalFileTracer({
          filePath: "unused",
          maxBytes: 1024,
          maxFiles: 1,
          batchWindowMs: 10_000,
          sink: {
            filePath: "unused",
            push: (record) => {
              if (record.type === "effect-span") records.push(record);
            },
            flush: Effect.void,
            close: () => Effect.void,
          },
          delegate: Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              delegates.push(span);
              return span;
            },
          }),
        });
        let span: Tracer.Span | undefined;
        const result = yield* Effect.gen(function* () {
          span = yield* Effect.currentSpan;
          return yield* Effect.failCause(cause);
        }).pipe(
          Effect.withSpan("failed-operation"),
          Effect.provideService(Tracer.Tracer, tracer),
          Effect.exit,
        );
        assert.isTrue(Exit.isFailure(result));
        assert.isDefined(span);
        for (const completed of [span!, ...delegates]) {
          assert.equal(completed.status._tag, "Ended");
          if (completed.status._tag === "Ended") {
            assert.strictEqual(completed.status.exit, result);
          }
        }
        assert.equal(records[0]?.exit._tag, Cause.hasInterrupts(cause) ? "Interrupted" : "Failure");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("normalizes circular arrays, maps, and sets without recursing forever", () => {
    const array: Array<unknown> = ["alpha"];
    array.push(array);

    const map = new Map<string, unknown>();
    map.set("self", map);

    const set = new Set<unknown>();
    set.add(set);

    assert.deepStrictEqual(
      compactTraceAttributes({
        array,
        map,
        set,
      }),
      {
        array: ["alpha", "[Circular]"],
        map: { self: "[Circular]" },
        set: ["[Circular]"],
      },
    );
  });

  it("normalizes invalid dates without throwing", () => {
    // @effect-diagnostics-next-line globalDate:off
    const invalidDate = new Date("not-a-real-date");
    assert.deepStrictEqual(
      compactTraceAttributes({
        invalidDate,
      }),
      {
        invalidDate: "Invalid Date",
      },
    );
  });

  nodeServicesIt("node services", (it) => {
    it.effect(
      "keeps trace producers responsive during a slow write, bounds the backlog, and drains on close",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const directory = yield* fs.makeTempDirectoryScoped({
              prefix: "t3-trace-backpressure-",
            });
            const tracePath = path.join(directory, "trace.ndjson");
            const started = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const closed = yield* Ref.make(false);
            const sink = yield* makeTraceSink({
              filePath: tracePath,
              maxBytes: 5_000_000,
              maxFiles: 2,
              batchWindowMs: 10_000,
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                writeFile: (file, data, options) =>
                  Effect.gen(function* () {
                    yield* Deferred.succeed(started, undefined);
                    yield* Deferred.await(release);
                    yield* fs.writeFile(file, data, options);
                  }),
              }),
            );
            sink.push(makeRecord("first"));
            const flushing = yield* Effect.forkChild(sink.flush);
            yield* Deferred.await(started);
            // These pushes return while the write is held. The backlog keeps one
            // trace file of records: every small one, then large ones until the
            // next would not fit.
            for (let index = 0; index < 2_000; index++)
              sink.push(makeRecord("small", String(index)));
            for (let index = 0; index < 3; index++)
              sink.push({ ...makeRecord("large"), attributes: { payload: "x".repeat(2_000_000) } });
            const closing = yield* Effect.forkChild(
              sink.close().pipe(Effect.tap(() => Ref.set(closed, true))),
            );
            yield* Effect.yieldNow;
            assert.isFalse(yield* Ref.get(closed));
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(flushing);
            yield* Fiber.join(closing);
            const records = yield* readTraceRecords(tracePath);
            assert.deepStrictEqual(
              records.map((record) => record.name),
              ["first", ...Array.from({ length: 2_000 }, () => "small"), "large", "large"],
            );
            assert.isTrue(yield* Ref.get(closed));
          }),
        ),
    );

    it.effect("flushes buffered trace records on close", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");

          const sink = yield* makeTraceSink({
            filePath: tracePath,
            maxBytes: 1024,
            maxFiles: 2,
            batchWindowMs: 10_000,
          });

          sink.push(makeRecord("alpha"));
          sink.push(makeRecord("beta"));
          yield* sink.close();

          const lines = yield* readTraceRecords(tracePath);

          assert.equal(lines.length, 2);
          assert.equal(lines[0]?.name, "alpha");
          assert.equal(lines[1]?.name, "beta");
        }),
      ),
    );

    it.effect("reports successful logical trace writes", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");
          const reported = yield* Ref.make<ReadonlyArray<TraceSinkFlushStats>>([]);

          const sink = yield* makeTraceSink({
            filePath: tracePath,
            maxBytes: 1024,
            maxFiles: 2,
            batchWindowMs: 10_000,
            onFlush: (stats) => Ref.update(reported, (current) => [...current, stats]),
          });

          sink.push(makeRecord("attributed"));
          yield* sink.flush;

          const stats = yield* Ref.get(reported);
          assert.equal(stats.length, 1);
          assert.equal(stats[0]?.count, 1);
          assert.isAbove(stats[0]?.logicalWriteBytes ?? 0, 0);
        }),
      ),
    );

    it.effect("rotates the trace file when the configured max size is exceeded", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");

          const sink = yield* makeTraceSink({
            filePath: tracePath,
            maxBytes: 500,
            maxFiles: 2,
            batchWindowMs: 10_000,
          });

          for (let index = 0; index < 8; index += 1) {
            sink.push(makeRecord("rotate", `${index}-${"x".repeat(48)}`));
            yield* sink.flush;
          }
          yield* sink.close();

          const matchingFiles = Arr.sort(
            (yield* fileSystem.readDirectory(tempDir)).filter(
              (entry) =>
                entry === "shared.trace.ndjson" || entry.startsWith("shared.trace.ndjson."),
            ),
            Order.String,
          );

          assert.equal(
            matchingFiles.some((entry) => entry === "shared.trace.ndjson.1"),
            true,
          );
          assert.equal(
            matchingFiles.some((entry) => entry === "shared.trace.ndjson.3"),
            false,
          );
        }),
      ),
    );

    it.effect("keeps every trace file within the configured limit for threshold flushes", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");
          const maxBytes = 1_024;

          const sink = yield* makeTraceSink({
            filePath: tracePath,
            maxBytes,
            maxFiles: 2,
            batchWindowMs: 10_000,
          });

          for (let index = 0; index < 256; index += 1) {
            sink.push(makeRecord("threshold", `${index}-${"x".repeat(48)}`));
          }
          yield* sink.close();

          const matchingFiles = (yield* fileSystem.readDirectory(tempDir)).filter(
            (entry) => entry === "shared.trace.ndjson" || entry.startsWith("shared.trace.ndjson."),
          );
          assert.include(matchingFiles, "shared.trace.ndjson.1");
          for (const entry of matchingFiles) {
            const stat = yield* fileSystem.stat(path.join(tempDir, entry));
            assert.isAtMost(Number(stat.size), maxBytes, entry);
          }
        }),
      ),
    );

    it.effect("drops a single trace record that cannot fit within the configured limit", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");
          const maxBytes = 1_024;

          const sink = yield* makeTraceSink({
            filePath: tracePath,
            maxBytes,
            maxFiles: 2,
            batchWindowMs: 10_000,
          });

          sink.push(makeRecord("oversized", "x".repeat(maxBytes * 2)));
          sink.push(makeRecord("retained"));
          yield* sink.close();

          const records = yield* readTraceRecords(tracePath);
          const stat = yield* fileSystem.stat(tracePath);
          assert.deepEqual(
            records.map((record) => record.name),
            ["retained"],
          );
          assert.isAtMost(Number(stat.size), maxBytes);
        }),
      ),
    );

    it.effect("drops only the invalid trace record when serialization fails", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");

          const sink = yield* makeTraceSink({
            filePath: tracePath,
            maxBytes: 1024,
            maxFiles: 2,
            batchWindowMs: 10_000,
          });

          const circular: Array<unknown> = [];
          circular.push(circular);

          sink.push(makeRecord("alpha"));
          sink.push({
            ...makeRecord("invalid"),
            attributes: {
              circular,
            },
          } as TraceRecord);
          sink.push(makeRecord("beta"));
          yield* sink.close();

          const lines = yield* readTraceRecords(tracePath);

          assert.deepStrictEqual(
            lines.map((line) => line.name),
            ["alpha", "beta"],
          );
        }),
      ),
    );

    it.effect("drops records after a failed write and logs once per failure episode", () => {
      const logs: Array<{ readonly logLevel: string; readonly message: unknown }> = [];
      const captureLogs = Logger.make(({ logLevel, message }) => {
        logs.push({ logLevel, message });
      });
      const spans: Array<Tracer.NativeSpan> = [];
      const recordingTracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
        const tracePath = path.join(tempDir, "shared.trace.ndjson");
        // A directory at the trace path fails every append, like a full disk.
        yield* fileSystem.makeDirectory(tracePath);
        const write = vi.spyOn(fileSystem, "writeFile");
        yield* Effect.addFinalizer(() => Effect.sync(() => write.mockRestore()));

        const sink = yield* makeTraceSink({
          filePath: tracePath,
          maxBytes: 1024 * 1024,
          maxFiles: 2,
          batchWindowMs: 1_000,
        }).pipe(Effect.withTracer(recordingTracer));

        for (let index = 0; index < 1_024; index += 1) {
          sink.push(makeRecord("lost", String(index)));
        }
        yield* sink.flush;
        // Timed flushes run in the fiber forked inside the makeTraceSink span.
        for (let index = 0; index < 5; index += 1) {
          sink.push(makeRecord("lost"));
          yield* TestClock.adjust("1 second");
          yield* sink.flush;
        }

        // One write per batch, never a growing backlog.
        assert.deepStrictEqual(
          write.mock.calls.map(([, chunk]) => Buffer.from(chunk).toString().split("\n").length - 1),
          [1024, 1, 1, 1, 1, 1],
        );
        expect(logs).toEqual([
          { logLevel: "Warn", message: [expect.any(String), { filePath: tracePath }] },
        ]);

        // Once the disk recovers, new records are written and the loss is reported.
        yield* fileSystem.remove(tracePath, { recursive: true });
        sink.push(makeRecord("recovered"));
        yield* TestClock.adjust("1 second");
        yield* sink.flush;

        const records = yield* readTraceRecords(tracePath);
        assert.deepStrictEqual(
          records.map((record) => record.name),
          ["recovered"],
        );
        expect(logs[1]).toEqual({
          logLevel: "Info",
          message: [expect.any(String), { filePath: tracePath, droppedCount: 1_029 }],
        });

        // Healthy flushes after the recovery log nothing.
        sink.push(makeRecord("healthy"));
        yield* TestClock.adjust("1 second");
        yield* sink.flush;
        expect(logs).toHaveLength(2);

        // A new failure episode warns again.
        yield* fileSystem.remove(tracePath);
        yield* fileSystem.makeDirectory(tracePath);
        sink.push(makeRecord("lost-again"));
        yield* TestClock.adjust("1 second");
        yield* sink.flush;
        assert.deepStrictEqual(
          logs.map((log) => log.logLevel),
          ["Warn", "Info", "Warn"],
        );

        // The ended makeTraceSink span is never released, so it must not collect log events.
        assert.deepStrictEqual(
          spans.map((span) => [span.name, span.events.length]),
          [["makeTraceSink", 0]],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Logger.layer([captureLogs, Logger.tracerLogger], { mergeWithExisting: false }),
        ),
      );
    });

    it.effect("writes a warning without an active span as exactly one log record", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-log-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");
          const longMessage = "m".repeat(700);

          yield* Effect.scoped(
            Effect.logWarning(longMessage).pipe(
              Effect.annotateLogs({
                signedUrl: "https://example.com/file?token=annotation-secret&width=100",
                count: 3,
                details: { nested: "value" },
              }),
              Effect.provide(layerLogTest(tracePath)),
            ),
          );

          const records = yield* readTraceRecords(tracePath);
          assert.lengthOf(records, 1);
          const record = records[0]!;
          assert.equal(record.type, "log");
          assert.equal(record.level, "Warn");
          assert.equal(record.name.length, 500);
          assert.isTrue(record.name.endsWith("…[truncated]"));
          assert.match(record.traceId ?? "", /^[0-9a-f]{32}$/);
          assert.match(record.spanId, /^[0-9a-f]{16}$/);
          assert.equal(record.kind, "internal");
          assert.equal(record.sampled, true);
          assert.equal(record.startTimeUnixNano, record.endTimeUnixNano);
          assert.equal(record.durationMs, 0);
          assert.deepEqual(record.events, []);
          assert.equal(record.attributes["count"], 3);
          assert.equal(record.attributes["details"], '{"nested":"value"}');
          assert.equal(
            record.attributes["signedUrl"],
            "https://example.com/file?token=[REDACTED]&width=100",
          );
          assert.notInclude(JSON.stringify(record), "annotation-secret");
        }),
      ),
    );

    it.effect("adds a bounded redacted cause attribute to an orphan error log", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-log-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");

          yield* Effect.scoped(
            Effect.logError(
              "failed",
              Cause.fail(new Error("https://example.com/file?token=cause-secret")),
            ).pipe(Effect.provide(layerLogTest(tracePath))),
          );

          const records = yield* readTraceRecords(tracePath);
          assert.lengthOf(records, 1);
          const cause = records[0]?.attributes["cause"];
          assert.equal(records[0]?.type, "log");
          assert.equal(records[0]?.level, "Error");
          assert.isString(cause);
          assert.isAtMost((cause as string).length, 2_000);
          assert.include(cause, "token=[REDACTED]");
          assert.notInclude(cause, "cause-secret");
        }),
      ),
    );

    it.effect("keeps keys and passwords that errors and log lines quote out of the file", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-secrets-" });
        const tracePath = path.join(tempDir, "shared.trace.ndjson");
        const secret = "madeUp0123456789abcdefABCDEF";

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.logWarning(
              `Command failed: docker login -u me -p ${secret} registry`,
            ).pipe(
              Effect.annotateLogs({
                singleWordToken: `ghp_${secret}`,
                password: secret,
                command: ["docker", "login", "-p", secret],
                nested: { apiKey: secret },
              }),
            );
            yield* Effect.logInfo(`retrying with Authorization: Bearer ${secret}`).pipe(
              Effect.annotateLogs({
                stderr: `could not connect to postgres://me:${secret}@db/app`,
                singleWordToken: `sk-proj-${secret}`,
                password: secret,
                command: ["mongosh", "-p", secret],
              }),
              Effect.andThen(Effect.die(new Error(`git: the server refused ghp_${secret}`))),
              Effect.withSpan("inner"),
              Effect.withSpan("outer"),
              Effect.exit,
            );
          }).pipe(Effect.provide(layerLogTest(tracePath))),
        );

        const text = yield* fileSystem.readFileString(tracePath);
        assert.notInclude(text, secret);
        assert.include(text, "docker login -u me -p [REDACTED] registry");
        assert.include(text, "retrying with Authorization: Bearer [REDACTED]");
        assert.include(text, "postgres://me:[REDACTED]@db/app");
        assert.equal(text.split("git: the server refused [REDACTED]").length - 1 >= 2, true);
      }),
    );

    it.effect("keeps a warning inside a span as only a span event", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-log-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");

          yield* Effect.scoped(
            Effect.logWarning("inside the span").pipe(
              Effect.withSpan("log-inside-span"),
              Effect.provide(layerLogTest(tracePath)),
            ),
          );

          const records = yield* readTraceRecords(tracePath);
          assert.lengthOf(records, 1);
          assert.equal(records[0]?.type, "effect-span");
          assert.equal(records[0]?.name, "log-inside-span");
          assert.deepEqual(
            records[0]?.events.map((event) => event.name),
            ["inside the span"],
          );
        }),
      ),
    );

    it.effect("does not write messages below warning", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-log-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");

          yield* Effect.scoped(
            Effect.logInfo("info stays console-only").pipe(Effect.provide(layerLogTest(tracePath))),
          );

          assert.isFalse(yield* fileSystem.exists(tracePath));
        }),
      ),
    );

    it.effect("writes nested spans to disk and captures log messages as span events", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-local-tracer-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");

          yield* Effect.scoped(
            Effect.gen(function* () {
              const program = Effect.gen(function* () {
                yield* Effect.annotateCurrentSpan({
                  "demo.parent": true,
                });
                yield* Effect.logInfo("parent event");
                yield* Effect.gen(function* () {
                  yield* Effect.annotateCurrentSpan({
                    "demo.child": true,
                  });
                  yield* Effect.logInfo("child event");
                }).pipe(Effect.withSpan("child-span"));
              }).pipe(Effect.withSpan("parent-span"));

              yield* program.pipe(Effect.provide(layerTest(tracePath)));
            }),
          );

          const records = yield* readTraceRecords(tracePath);
          assert.equal(records.length, 2);

          const parent = records.find((record) => record.name === "parent-span");
          const child = records.find((record) => record.name === "child-span");

          assert.notEqual(parent, undefined);
          assert.notEqual(child, undefined);
          if (!parent || !child) {
            return;
          }

          assert.equal(child.parentSpanId, parent.spanId);
          assert.equal(parent.attributes["demo.parent"], true);
          assert.equal(child.attributes["demo.child"], true);
          assert.equal(
            parent.events.some((event) => event.name === "parent event"),
            true,
          );
          assert.equal(
            child.events.some((event) => event.name === "child event"),
            true,
          );
          assert.equal(
            child.events.some((event) => event.attributes["effect.logLevel"] === "INFO"),
            true,
          );
        }),
      ),
    );

    it.effect("serializes interrupted spans with an interrupted exit status", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-local-tracer-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");

          yield* Effect.scoped(
            Effect.exit(
              Effect.interrupt.pipe(
                Effect.withSpan("interrupt-span"),
                Effect.provide(layerTest(tracePath)),
              ),
            ),
          );

          const records = yield* readTraceRecords(tracePath);
          assert.equal(records.length, 1);
          assert.equal(records[0]?.name, "interrupt-span");
          assert.equal(records[0]?.exit?._tag, "Interrupted");
        }),
      ),
    );
  });
});

describe("OtlpHeadersFromString", () => {
  const decode = Schema.decodeUnknownSync(OtlpHeadersFromString);

  it.each([
    {
      name: "decodes percent-encoded values",
      input: "authorization=Basic%20abc%3D%3D,x-tenant=t3",
      expected: { authorization: "Basic abc==", "x-tenant": "t3" },
    },
    {
      name: "ignores whitespace around separators",
      input: "authorization=Basic%20abc%3D%3D, x-tenant = t3 ,",
      expected: { authorization: "Basic abc==", "x-tenant": "t3" },
    },
    {
      name: "keeps literal equals signs inside a value",
      input: "authorization=Bearer abc==",
      expected: { authorization: "Bearer abc==" },
    },
    {
      name: "keeps an empty value",
      input: "x-empty=",
      expected: { "x-empty": "" },
    },
  ])("$name", ({ input, expected }) => {
    expect(decode(input)).toEqual(expected);
  });

  it.each([
    { name: "rejects a pair without a separator", input: "authorization" },
    { name: "rejects a pair without a key", input: "=value" },
    { name: "rejects a malformed percent-encoding", input: "authorization=%E0" },
  ])("$name", ({ input }) => {
    expect(() => decode(input)).toThrow();
  });
});
