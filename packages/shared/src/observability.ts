// @effect-diagnostics nodeBuiltinImport:off -- The console shows objects as `inspect` does.
import * as NodeUtil from "node:util";

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as ExitRuntime from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Inspectable from "effect/Inspectable";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";
import { Hex } from "effect/encoding";
import { OtlpResource, OtlpTracer, OtlpSerialization } from "effect/observability";

import { redactHttpAttribute, redactHttpUrl } from "./httpObservability.ts";
import { isSecretField, sanitizeDiagnosticText, sanitizeDiagnosticValue } from "./secretText.ts";
import { makeAsyncRotatingFileSink } from "./logging.ts";

export const OtlpProtocol = Schema.Literals(["http/json", "http/protobuf"]);
export type OtlpProtocol = typeof OtlpProtocol.Type;
export const layerOtlpSerialization = (protocol: OtlpProtocol) =>
  protocol === "http/protobuf" ? OtlpSerialization.layerProtobuf : OtlpSerialization.layerJson;

/**
 * How one signal is exported, once whichever source named that signal's
 * endpoint has been resolved. Held per signal rather than per process, so a
 * wire format or a credential cannot be paired by hand with an endpoint that
 * came from somewhere else.
 */
export interface SignalExport {
  readonly protocol: OtlpProtocol;
  readonly headers: Readonly<Record<string, string>> | undefined;
  readonly exportIntervalMs: number;
}

/** What SSHCode exports with when nothing configured a signal. */
export const DEFAULT_SIGNAL_EXPORT: SignalExport = {
  protocol: "http/json",
  headers: undefined,
  exportIntervalMs: 10_000,
};

const FLUSH_BUFFER_THRESHOLD = 256;

export type TraceAttributes = Readonly<Record<string, unknown>>;

export interface TraceRecordEvent {
  readonly name: string;
  readonly timeUnixNano: string;
  readonly attributes: Readonly<Record<string, unknown>>;
}

export interface TraceRecordLink {
  readonly traceId: string;
  readonly spanId: string;
  readonly attributes: Readonly<Record<string, unknown>>;
}

interface BaseTraceRecord {
  readonly name: string;
  readonly kind: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly sampled: boolean;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly durationMs: number;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: ReadonlyArray<TraceRecordEvent>;
  readonly links: ReadonlyArray<TraceRecordLink>;
}

export interface EffectTraceRecord extends BaseTraceRecord {
  readonly type: "effect-span";
  readonly exit:
    | {
        readonly _tag: "Success";
      }
    | {
        readonly _tag: "Interrupted";
        readonly cause: string;
      }
    | {
        readonly _tag: "Failure";
        readonly cause: string;
      };
}

export interface OtlpTraceRecord extends BaseTraceRecord {
  readonly type: "otlp-span";
  readonly resourceAttributes: Readonly<Record<string, unknown>>;
  readonly scope: Readonly<{
    readonly name?: string;
    readonly version?: string;
    readonly attributes: Readonly<Record<string, unknown>>;
  }>;
  readonly status?:
    | {
        readonly code?: string;
        readonly message?: string;
      }
    | undefined;
}

export interface LogTraceRecord extends BaseTraceRecord {
  readonly type: "log";
  readonly level: string;
}

export type TraceRecord = EffectTraceRecord | OtlpTraceRecord | LogTraceRecord;

function isStructuralTag(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    /^[A-Za-z][A-Za-z0-9._:/-]*$/.test(value)
  );
}

export function errorTag(error: unknown): string {
  try {
    if (typeof error === "object" && error !== null && "_tag" in error) {
      return isStructuralTag(error._tag) ? error._tag : "TaggedError";
    }
    if (error instanceof Error) {
      return isStructuralTag(error.name) ? error.name : "Error";
    }
  } catch {
    return "UnknownError";
  }
  return typeof error;
}

export function causeErrorTag(cause: Cause.Cause<unknown>): string {
  const failure = Cause.findErrorOption(cause);
  if (Option.isSome(failure)) {
    return errorTag(failure.value);
  }
  return cause.reasons[0]?._tag ?? "Empty";
}

export interface TraceSinkOptions {
  readonly filePath: string;
  readonly maxBytes: number;
  readonly maxFiles: number;
  readonly batchWindowMs: number;
  readonly onFlush?: (stats: TraceSinkFlushStats) => Effect.Effect<void>;
}

export interface TraceSinkFlushStats {
  readonly logicalWriteBytes: number;
  readonly count: number;
  readonly durationMs: number;
}

export interface TraceSink {
  readonly filePath: string;
  push: (record: TraceRecord) => void;
  flush: Effect.Effect<void>;
  close: () => Effect.Effect<void>;
}

export interface LocalFileTracerOptions extends TraceSinkOptions {
  readonly delegate?: Tracer.Tracer;
  readonly sink?: TraceSink;
  /**
   * Spans with these names reach the file only when they fail or take at
   * least `routineSpanMinDurationMs`. Busy routine work (each SQL statement,
   * a settlement sweep's per-thread check) otherwise fills the file within
   * minutes. The delegate still receives every span.
   */
  readonly routineSpanNames?: ReadonlySet<string>;
  readonly routineSpanMinDurationMs?: number;
}

type OtlpSpan = OtlpTracer.ScopeSpan["spans"][number];
type OtlpSpanEvent = OtlpSpan["events"][number];
type OtlpSpanLink = OtlpSpan["links"][number];
type OtlpSpanStatus = OtlpSpan["status"];

interface SerializableSpan {
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parent: Option.Option<Tracer.AnySpan>;
  readonly status: Tracer.SpanStatus;
  readonly sampled: boolean;
  readonly kind: Tracer.SpanKind;
  readonly attributes: ReadonlyMap<string, unknown>;
  readonly links: ReadonlyArray<Tracer.SpanLink>;
  readonly events: ReadonlyArray<
    readonly [name: string, startTime: bigint, attributes: Record<string, unknown>]
  >;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function markSeen(value: object, seen: WeakSet<object>): boolean {
  if (seen.has(value)) {
    return true;
  }
  seen.add(value);
  return false;
}

function normalizeJsonValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value ?? null;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      ...(value.stack ? { stack: value.stack } : {}),
    };
  }
  if (Array.isArray(value)) {
    if (markSeen(value, seen)) {
      return "[Circular]";
    }
    return value.map((entry) => normalizeJsonValue(entry, seen));
  }
  if (value instanceof Map) {
    if (markSeen(value, seen)) {
      return "[Circular]";
    }
    return Object.fromEntries(
      Array.from(value.entries(), ([key, entryValue]) => [
        String(key),
        normalizeJsonValue(entryValue, seen),
      ]),
    );
  }
  if (value instanceof Set) {
    if (markSeen(value, seen)) {
      return "[Circular]";
    }
    return Array.from(value.values(), (entry) => normalizeJsonValue(entry, seen));
  }
  if (!isPlainObject(value)) {
    return String(value);
  }
  if (markSeen(value, seen)) {
    return "[Circular]";
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entryValue]) => [key, normalizeJsonValue(entryValue, seen)]),
  );
}

export function compactTraceAttributes(
  attributes: Readonly<Record<string, unknown>>,
): TraceAttributes {
  const entries: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) {
      entries.push([key, normalizeJsonValue(value)]);
    }
  }
  return Object.fromEntries(entries);
}

function formatTraceExit(exit: Exit.Exit<unknown, unknown>): EffectTraceRecord["exit"] {
  if (ExitRuntime.isSuccess(exit)) {
    return { _tag: "Success" };
  }
  if (Cause.hasInterruptsOnly(exit.cause)) {
    return {
      _tag: "Interrupted",
      cause: Cause.pretty(exit.cause),
    };
  }
  return {
    _tag: "Failure",
    cause: Cause.pretty(exit.cause),
  };
}

const TRACE_ATTRIBUTE_MAX_LENGTH = 500;
const TRACE_ATTRIBUTE_TRUNCATED_LENGTH = 200;
const TRACE_ATTRIBUTE_TRUNCATION_SUFFIX = "…[truncated]";
const ALWAYS_TRUNCATED_TRACE_ATTRIBUTES: ReadonlySet<string> = new Set(["db.query.text"]);

function truncateTraceString(value: string, length: number): string {
  const last = value.charCodeAt(length - 1);
  const end = length - (last >= 0xd800 && last <= 0xdbff ? 1 : 0);
  return `${value.slice(0, end)}${TRACE_ATTRIBUTE_TRUNCATION_SUFFIX}`;
}

// Clamps strings nested inside already-normalized attribute values (arrays and
// plain objects from normalizeJsonValue, e.g. an Error's `stack`). Returns the
// input reference when nothing was clamped.
function truncateNestedValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length <= TRACE_ATTRIBUTE_MAX_LENGTH
      ? value
      : truncateTraceString(value, TRACE_ATTRIBUTE_MAX_LENGTH);
  }
  if (Array.isArray(value)) {
    const truncated = value.map(truncateNestedValue);
    return truncated.some((entry, index) => entry !== value[index]) ? truncated : value;
  }
  if (isPlainObject(value)) {
    let truncated: Record<string, unknown> | undefined;
    for (const [key, entry] of Object.entries(value)) {
      const next = truncateNestedValue(entry);
      if (next === entry) continue;
      truncated ??= { ...value };
      truncated[key] = next;
    }
    return truncated ?? value;
  }
  return value;
}

/**
 * Clamps oversized attribute values on the serialized trace record so the file
 * sink stays small, including strings nested inside arrays and objects (e.g.
 * error stacks). Returns a new record when anything was clamped; never
 * mutates the input (the live span's attributes are shared with other tracers).
 */
export function truncateTraceAttributes(attributes: TraceAttributes): TraceAttributes {
  let truncated: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value === "string" && ALWAYS_TRUNCATED_TRACE_ATTRIBUTES.has(key)) {
      if (value.length <= TRACE_ATTRIBUTE_TRUNCATED_LENGTH) continue;
      truncated ??= { ...attributes };
      truncated[key] = truncateTraceString(value, TRACE_ATTRIBUTE_TRUNCATED_LENGTH);
      continue;
    }
    const next = truncateNestedValue(value);
    if (next === value) continue;
    truncated ??= { ...attributes };
    truncated[key] = next;
  }
  return truncated ?? attributes;
}

/**
 * `Logger.consolePretty` without the keys and passwords that errors and commands quote: what is
 * printed lands in log files, which people attach to bug reports. The link that signs in the first
 * browser is printed to be opened, so `pairingUrl` stays whole.
 */
export const consoleLogger = (): Logger.Logger<unknown, void> => {
  const pretty = Logger.consolePretty();
  return Logger.make((options) => {
    const target = options.fiber.getRef(Console.Console);
    const clean = (args: ReadonlyArray<unknown>) =>
      args.length === 2 &&
      typeof args[0] === "string" &&
      NodeUtil.stripVTControlCharacters(args[0]).trim() === "pairingUrl:"
        ? args
        : args.map((arg) => {
            if (arg === null || (typeof arg !== "string" && typeof arg !== "object")) return arg;
            const text = typeof arg === "string" ? arg : NodeUtil.inspect(arg);
            const safe = sanitizeDiagnosticText(text);
            return safe === text ? arg : safe;
          });
    const console: Console.Console = Object.create(target, {
      log: { value: (...args: ReadonlyArray<unknown>) => target.log(...clean(args)) },
      error: { value: (...args: ReadonlyArray<unknown>) => target.error(...clean(args)) },
    });
    const fiber: typeof options.fiber = Object.create(options.fiber, {
      getRef: {
        value: <A>(ref: Context.Reference<A>) =>
          (ref as unknown) === Console.Console ? console : options.fiber.getRef(ref),
      },
    });
    pretty.log({ ...options, fiber });
  });
};

const TRACE_LOG_TEXT_MAX_LENGTH = 500;
const TRACE_LOG_CAUSE_MAX_LENGTH = 2_000;

/**
 * Unlike `truncateTraceString`, the returned string includes the suffix inside
 * the requested length. Log records promise a hard cap because they are the
 * only copy of warnings that never joined a span.
 */
function truncateTraceLogString(value: string, length: number): string {
  if (value.length <= length) return value;
  const keep = length - TRACE_ATTRIBUTE_TRUNCATION_SUFFIX.length;
  const last = value.charCodeAt(keep - 1);
  const end = keep - (last >= 0xd800 && last <= 0xdbff ? 1 : 0);
  return `${value.slice(0, end)}${TRACE_ATTRIBUTE_TRUNCATION_SUFFIX}`;
}

/**
 * Errors and log lines quote commands, headers and server answers, so they lose more than URLs do.
 * A failure is written once for each span it passes through: the last text is remembered.
 */
let lastFailureText = { text: "", safe: "" };
function redactFailureText(text: string): string {
  if (lastFailureText.text !== text) {
    lastFailureText = { text, safe: sanitizeDiagnosticText(redactHttpUrl(text)) };
  }
  return lastFailureText.safe;
}

/** An event of a span is a log line; single-word fields can still carry a key or token. */
const redactLogText = (text: string) => sanitizeDiagnosticText(redactHttpUrl(text));

const redactLogAttribute = (key: string, value: unknown): unknown => {
  if (typeof value === "string") {
    if (isSecretField(key, value)) return "[REDACTED]";
    if (/^(?:url\.query|http\.query)$/.test(key)) return redactHttpUrl(`?${value}`).slice(1);
    return redactLogText(value);
  }
  if (value instanceof Error) {
    const message = redactLogText(value.message);
    const stack = value.stack === undefined ? undefined : redactLogText(value.stack);
    if (message === value.message && stack === value.stack) return value;
    const error = new Error(message);
    error.name = value.name;
    if (stack !== undefined) error.stack = stack;
    else delete error.stack;
    return error;
  }
  return sanitizeDiagnosticValue(redactHttpAttribute(key, value), key);
};

function traceLogMessageText(message: unknown): string {
  const value = Array.isArray(message) && message.length === 1 ? message[0] : message;
  return truncateTraceLogString(
    redactLogText(Inspectable.toStringUnknown(value)),
    TRACE_LOG_TEXT_MAX_LENGTH,
  );
}

function traceLogAttributeValue(key: string, value: unknown): unknown {
  const normalized = normalizeJsonValue(redactLogAttribute(key, value));
  if (
    normalized === null ||
    typeof normalized === "boolean" ||
    (typeof normalized === "number" && Number.isFinite(normalized))
  ) {
    return normalized;
  }
  const text =
    typeof normalized === "string"
      ? normalized
      : typeof normalized === "number"
        ? String(normalized)
        : (JSON.stringify(normalized) ?? String(normalized));
  return truncateTraceLogString(text, TRACE_LOG_TEXT_MAX_LENGTH);
}

/**
 * Writes warning-or-higher log messages that have no active span to the local
 * trace sink. In-span messages are left to `Logger.tracerLogger`, so they stay
 * span events and are never duplicated as standalone records.
 */
export const makeTraceLogLogger = (sink: TraceSink): Logger.Logger<unknown, void> =>
  Logger.make(({ cause, fiber, logLevel, message }) => {
    if (logLevel !== "Warn" && logLevel !== "Error" && logLevel !== "Fatal") return;
    if (fiber.cache.span !== undefined) return;

    const timeUnixNano = fiber.getRef(Clock.Clock).currentTimeNanosUnsafe().toString();
    const attributes: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fiber.getRef(References.CurrentLogAnnotations))) {
      attributes[key] = traceLogAttributeValue(key, value);
    }
    if (cause.reasons.length > 0) {
      attributes.cause = truncateTraceLogString(
        redactFailureText(Cause.pretty(cause)),
        TRACE_LOG_CAUSE_MAX_LENGTH,
      );
    }

    sink.push({
      type: "log",
      name: traceLogMessageText(message),
      level: logLevel,
      traceId: Hex.random(32),
      spanId: Hex.random(16),
      sampled: true,
      kind: "internal",
      startTimeUnixNano: timeUnixNano,
      endTimeUnixNano: timeUnixNano,
      durationMs: 0,
      attributes,
      events: [],
      links: [],
    });
  });

function spanToTraceRecord(span: SerializableSpan): EffectTraceRecord {
  const status = span.status as Extract<Tracer.SpanStatus, { _tag: "Ended" }>;
  const parentSpanId = Option.getOrUndefined(span.parent)?.spanId;

  return {
    type: "effect-span",
    name: span.name,
    traceId: span.traceId,
    spanId: span.spanId,
    ...(parentSpanId ? { parentSpanId } : {}),
    sampled: span.sampled,
    kind: span.kind,
    startTimeUnixNano: String(status.startTime),
    endTimeUnixNano: String(status.endTime),
    durationMs: Number(status.endTime - status.startTime) / 1_000_000,
    attributes: truncateTraceAttributes(
      compactTraceAttributes(Object.fromEntries(span.attributes)),
    ),
    events: span.events.map(([name, startTime, attributes]) => ({
      name,
      timeUnixNano: String(startTime),
      attributes: truncateTraceAttributes(compactTraceAttributes(attributes)),
    })),
    links: span.links.map((link) => ({
      traceId: link.span.traceId,
      spanId: link.span.spanId,
      attributes: truncateTraceAttributes(compactTraceAttributes(link.attributes)),
    })),
    exit: formatTraceExit(status.exit),
  };
}

export const makeTraceSink = Effect.fn("makeTraceSink")(function* (options: TraceSinkOptions) {
  const sink = yield* makeAsyncRotatingFileSink({
    filePath: options.filePath,
    maxBytes: options.maxBytes,
    maxFiles: options.maxFiles,
  }).pipe(Effect.orDie);

  let buffer: Array<{ readonly text: string; readonly bytes: number }> = [];
  let bufferBytes = 0;
  // While a write is slow, push keeps up to one trace file of records (at least
  // 4 MiB), so the spans that time a stall still reach the file. Only a disk
  // that stays stuck drops records, instead of growing memory or blocking push.
  const maxBufferBytes = Math.max(options.maxBytes, 4 * 1024 * 1024);
  const wakeRequests = yield* Queue.sliding<void>(1);
  const flushRequests = yield* Queue.sliding<void>(1);
  const flushSemaphore = yield* Semaphore.make(1);
  // A failure episode starts at the first dropped record and ends when a flush
  // sees that the latest write succeeded. Flush checks once per window, so a
  // disk that flaps inside one window stays one episode.
  let writeFailing = false;
  let droppedCount = 0;
  let failureReported = false;
  let pendingFlushStats: TraceSinkFlushStats = {
    logicalWriteBytes: 0,
    count: 0,
    durationMs: 0,
  };

  const flushBuffered = Effect.gen(function* () {
    if (buffer.length === 0) {
      return;
    }

    const records = buffer;
    buffer = [];
    bufferBytes = 0;
    let persistedCount = 0;

    while (persistedCount < records.length) {
      // push drops any record larger than a file, so the first one always fits.
      const firstRecordBytes = records[persistedCount]!.bytes;
      let nextIndex = persistedCount + 1;
      let chunkBytes = firstRecordBytes;
      while (nextIndex < records.length) {
        const nextRecordBytes = records[nextIndex]!.bytes;
        if (chunkBytes + nextRecordBytes > options.maxBytes) break;
        chunkBytes += nextRecordBytes;
        nextIndex += 1;
      }

      const chunk = records
        .slice(persistedCount, nextIndex)
        .map((record) => record.text)
        .join("");
      const startedAt = performance.now();
      const written = yield* sink.write(chunk).pipe(Effect.result);
      if (Result.isFailure(written)) {
        // A failing disk (ENOSPC, EACCES, EIO) drops the rest of the batch.
        // Retrying it would grow the backlog, and every later push would
        // retry all of it.
        writeFailing = true;
        droppedCount += records.length - persistedCount;
        return;
      }
      writeFailing = false;
      pendingFlushStats = {
        logicalWriteBytes: pendingFlushStats.logicalWriteBytes + chunkBytes,
        count: pendingFlushStats.count + nextIndex - persistedCount,
        durationMs: pendingFlushStats.durationMs + Math.max(0, performance.now() - startedAt),
      };
      persistedCount = nextIndex;
    }
  });

  // Logs once when writes start failing and once when they recover, so a disk
  // that stays broken costs one line, not one per flush.
  const flush = flushSemaphore
    .withPermits(1)(
      Effect.gen(function* () {
        const droppedAtStart = droppedCount;
        yield* flushBuffered;
        const stats = pendingFlushStats;
        pendingFlushStats = {
          logicalWriteBytes: 0,
          count: 0,
          durationMs: 0,
        };
        if (stats.count > 0 && options.onFlush) {
          yield* options.onFlush(stats).pipe(Effect.ignore);
        }
        if (droppedCount > 0 && !failureReported) {
          failureReported = true;
          yield* Effect.logWarning(
            "Trace writer could not keep up, dropping records until it recovers",
            {
              filePath: options.filePath,
            },
          );
        } else if (failureReported && !writeFailing && droppedCount === droppedAtStart) {
          yield* Effect.logInfo("Trace writes recovered", {
            filePath: options.filePath,
            droppedCount,
          });
          failureReported = false;
          droppedCount = 0;
        }
      }),
    )
    .pipe(
      // A cancelled write still completes in the OS. Finish it before another
      // flush rotates the file or the scope's finalizer drains the remaining records.
      Effect.uninterruptible,
      Effect.withTracerEnabled(false),
      // The timed fiber inherits the makeTraceSink span. That span has ended but
      // lives as long as the sink, so the tracer logger must not add logs to it.
      Effect.updateContext(Context.omit(Tracer.ParentSpan)<never>),
    );

  yield* Effect.addFinalizer(() => flush.pipe(Effect.ignore));
  const waitForBatchWindow = Effect.gen(function* () {
    while (buffer.length < FLUSH_BUFFER_THRESHOLD) {
      yield* Queue.take(flushRequests);
    }
  }).pipe(Effect.timeoutOption(`${options.batchWindowMs} millis`));
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      // Sleep while empty unless a non-disk-error backlog warning is waiting to report recovery.
      while (buffer.length === 0 && (!failureReported || writeFailing)) {
        yield* Queue.take(wakeRequests);
      }
      if (buffer.length < FLUSH_BUFFER_THRESHOLD) yield* waitForBatchWindow;
      yield* flush;
    }).pipe(Effect.forever),
  );

  return {
    filePath: options.filePath,
    push(record) {
      try {
        const text = `${JSON.stringify(record)}\n`;
        const bytes = Buffer.byteLength(text);
        if (bytes > options.maxBytes) return;
        if (bufferBytes + bytes > maxBufferBytes) {
          droppedCount++;
          return;
        }
        buffer.push({ text, bytes });
        bufferBytes += bytes;
        if (buffer.length === 1) {
          Queue.offerUnsafe(wakeRequests, undefined);
        }
        if (buffer.length >= FLUSH_BUFFER_THRESHOLD) {
          Queue.offerUnsafe(flushRequests, undefined);
        }
      } catch {
        return;
      }
    },
    flush,
    close: () => flush,
  } satisfies TraceSink;
});

/**
 * Effect's Toolkit annotates every tool call's span with its raw arguments as
 * `parameters`. Agents pass typed text, page scripts and message bodies there,
 * so a trace keeps only the argument names. A name that is not a plain
 * identifier could itself carry text, so then nothing is kept.
 */
const TOOL_PARAMETERS_ATTRIBUTE = "parameters";
const REDACTED_TOOL_ARGUMENT = "[redacted]";
const TOOL_ARGUMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_TRACED_TOOL_ARGUMENTS = 64;

const redactToolParameters = (value: unknown): unknown => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return REDACTED_TOOL_ARGUMENT;
  }
  const names = Object.keys(value);
  return names.length <= MAX_TRACED_TOOL_ARGUMENTS &&
    names.every((name) => TOOL_ARGUMENT_NAME.test(name))
    ? Object.fromEntries(names.map((name) => [name, REDACTED_TOOL_ARGUMENT]))
    : REDACTED_TOOL_ARGUMENT;
};

class LocalFileSpan implements Tracer.Span {
  readonly _tag = "Span";
  readonly name: string;
  readonly spanId: string;
  readonly traceId: string;
  readonly parent: Option.Option<Tracer.AnySpan>;
  readonly annotations: Tracer.Span["annotations"];
  readonly links: Array<Tracer.SpanLink>;
  readonly sampled: boolean;
  readonly kind: Tracer.SpanKind;

  status: Tracer.SpanStatus;
  attributes: Map<string, unknown>;
  events: Array<[name: string, startTime: bigint, attributes: Record<string, unknown>]>;
  private readonly delegate: Tracer.Span;
  private readonly push: (record: EffectTraceRecord) => void;
  private readonly isRoutine: (span: LocalFileSpan, durationNanos: bigint) => boolean;
  private readonly deferRedaction: boolean;
  private readonly hasExternalDelegate: boolean;

  constructor(
    options: Parameters<Tracer.Tracer["span"]>[0],
    delegate: Tracer.Span,
    push: (record: EffectTraceRecord) => void,
    isRoutine: (span: LocalFileSpan, durationNanos: bigint) => boolean = () => false,
    deferRedaction = false,
    hasExternalDelegate = true,
  ) {
    this.delegate = delegate;
    this.push = push;
    this.isRoutine = isRoutine;
    this.deferRedaction = deferRedaction;
    this.hasExternalDelegate = hasExternalDelegate;
    this.name = delegate.name;
    this.spanId = delegate.spanId;
    this.traceId = delegate.traceId;
    this.parent = options.parent;
    this.annotations = options.annotations;
    this.links = options.links.length === 0 ? [] : [...options.links];
    this.sampled = delegate.sampled;
    this.kind = delegate.kind;
    this.status = {
      _tag: "Started",
      startTime: options.startTime,
    };
    this.attributes = new Map();
    this.events = [];
  }

  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    const isSuccess = ExitRuntime.isSuccess(exit);
    const shouldEmit =
      this.sampled && !(isSuccess && this.isRoutine(this, endTime - this.status.startTime));
    if (!shouldEmit && !this.hasExternalDelegate) {
      this.status = {
        _tag: "Ended",
        startTime: this.status.startTime,
        endTime,
        exit: ExitRuntime.void,
      };
      this.delegate.end(endTime, ExitRuntime.void);
      return;
    }
    // Cached lookup fibers retain parent spans. Traces need success status, not result payloads.
    let traceExit: Exit.Exit<unknown, unknown> = isSuccess ? ExitRuntime.void : exit;
    if (!isSuccess) {
      const pretty = Cause.pretty(exit.cause);
      const safe = redactFailureText(pretty);
      if (safe !== pretty) traceExit = ExitRuntime.die(new Error(safe));
    }
    this.status = {
      _tag: "Ended",
      startTime: this.status.startTime,
      endTime,
      exit: traceExit,
    };
    this.delegate.end(endTime, traceExit);

    if (shouldEmit) {
      if (this.deferRedaction && this.attributes.size > 0) {
        for (const [key, value] of this.attributes) {
          const safeValue =
            key === TOOL_PARAMETERS_ATTRIBUTE
              ? redactToolParameters(value)
              : redactHttpAttribute(key, value);
          if (safeValue !== value) this.attributes.set(key, safeValue);
        }
      }
      this.push(spanToTraceRecord(this));
    }
  }

  attribute(key: string, value: unknown): void {
    if (this.deferRedaction) {
      this.attributes.set(key, value);
      return;
    }
    const safeValue =
      key === TOOL_PARAMETERS_ATTRIBUTE
        ? redactToolParameters(value)
        : redactHttpAttribute(key, value);
    this.attributes.set(key, safeValue);
    this.delegate.attribute(key, safeValue);
  }

  event(name: string, startTime: bigint, attributes?: Record<string, unknown>): void {
    const nextAttributes = Object.fromEntries(
      Object.entries(attributes ?? {}).map(([key, value]) => [key, redactLogAttribute(key, value)]),
    );
    const safeName = redactLogText(name);
    this.events.push([safeName, startTime, nextAttributes]);
    this.delegate.event(safeName, startTime, nextAttributes);
  }

  addLinks(links: ReadonlyArray<Tracer.SpanLink>): void {
    const safe = links.map((link) => ({
      ...link,
      attributes: Object.fromEntries(
        Object.entries(link.attributes).map(([key, value]) => [
          key,
          redactHttpAttribute(key, value),
        ]),
      ),
    }));
    this.links.push(...safe);
    this.delegate.addLinks(safe);
  }
}

export const makeLocalFileTracer = Effect.fn("makeLocalFileTracer")(function* (
  options: LocalFileTracerOptions,
) {
  const sink =
    options.sink ??
    (yield* makeTraceSink({
      filePath: options.filePath,
      maxBytes: options.maxBytes,
      maxFiles: options.maxFiles,
      batchWindowMs: options.batchWindowMs,
      ...(options.onFlush ? { onFlush: options.onFlush } : {}),
    }));

  const hasExternalDelegate = options.delegate !== undefined;
  const delegate =
    options.delegate ??
    Tracer.make({
      span: (spanOptions) => new Tracer.NativeSpan(spanOptions),
    });

  const routineNames = options.routineSpanNames ?? new Set<string>();
  const routineMaxNanos = BigInt(Math.round((options.routineSpanMinDurationMs ?? 0) * 1_000_000));
  // A span that carries a log line did something worth keeping. Effect also marks the commit of
  // each SQL transaction on its span, which is no such line.
  const isRoutine = (span: LocalFileSpan, durationNanos: bigint) =>
    durationNanos < routineMaxNanos &&
    routineNames.has(span.name) &&
    span.events.every(([name]) => name.startsWith("effect.sql.transaction."));

  return Tracer.make({
    span(spanOptions) {
      const safeName = redactHttpUrl(spanOptions.name);
      const safeLinks =
        spanOptions.links.length === 0
          ? spanOptions.links
          : spanOptions.links.map((link) => ({
              ...link,
              attributes: Object.fromEntries(
                Object.entries(link.attributes).map(([key, value]) => [
                  key,
                  redactHttpAttribute(key, value),
                ]),
              ),
            }));
      const safeOptions =
        safeName === spanOptions.name && safeLinks === spanOptions.links
          ? spanOptions
          : { ...spanOptions, name: safeName, links: safeLinks };
      const deferRedaction =
        !hasExternalDelegate && routineMaxNanos > 0n && routineNames.has(safeName);
      return new LocalFileSpan(
        safeOptions,
        delegate.span(safeOptions),
        sink.push,
        isRoutine,
        deferRedaction,
        hasExternalDelegate,
      );
    },
    ...(delegate.context ? { context: delegate.context } : {}),
  });
});

const SPAN_KIND_MAP: Record<number, OtlpTraceRecord["kind"]> = {
  1: "internal",
  2: "server",
  3: "client",
  4: "producer",
  5: "consumer",
};

export function decodeOtlpTraceRecords(
  payload: OtlpTracer.TraceData,
): ReadonlyArray<OtlpTraceRecord> {
  const records: Array<OtlpTraceRecord> = [];

  for (const resourceSpan of payload.resourceSpans) {
    const resourceAttributes = decodeAttributes(resourceSpan.resource?.attributes ?? []);

    for (const scopeSpan of resourceSpan.scopeSpans) {
      for (const span of scopeSpan.spans) {
        records.push(
          otlpSpanToTraceRecord({
            resourceAttributes,
            scopeAttributes: decodeAttributes(
              "attributes" in scopeSpan.scope && Array.isArray(scopeSpan.scope.attributes)
                ? scopeSpan.scope.attributes
                : [],
            ),
            scopeName: scopeSpan.scope.name,
            scopeVersion:
              "version" in scopeSpan.scope && typeof scopeSpan.scope.version === "string"
                ? scopeSpan.scope.version
                : undefined,
            span,
          }),
        );
      }
    }
  }

  return records;
}

function otlpSpanToTraceRecord(input: {
  readonly resourceAttributes: Readonly<Record<string, unknown>>;
  readonly scopeAttributes: Readonly<Record<string, unknown>>;
  readonly scopeName: string | undefined;
  readonly scopeVersion: string | undefined;
  readonly span: OtlpSpan;
}): OtlpTraceRecord {
  return {
    type: "otlp-span",
    name: input.span.name,
    traceId: input.span.traceId,
    spanId: input.span.spanId,
    ...(input.span.parentSpanId ? { parentSpanId: input.span.parentSpanId } : {}),
    sampled: true,
    kind: normalizeSpanKind(input.span.kind),
    startTimeUnixNano: input.span.startTimeUnixNano,
    endTimeUnixNano: input.span.endTimeUnixNano,
    durationMs:
      Number(parseBigInt(input.span.endTimeUnixNano) - parseBigInt(input.span.startTimeUnixNano)) /
      1_000_000,
    attributes: decodeAttributes(input.span.attributes),
    resourceAttributes: input.resourceAttributes,
    scope: {
      ...(input.scopeName ? { name: input.scopeName } : {}),
      ...(input.scopeVersion ? { version: input.scopeVersion } : {}),
      attributes: input.scopeAttributes,
    },
    events: decodeEvents(input.span.events),
    links: decodeLinks(input.span.links),
    status: decodeStatus(input.span.status),
  };
}

function decodeStatus(input: OtlpSpanStatus): OtlpTraceRecord["status"] {
  const code = String(input.code);
  const message = input.message;

  return {
    code,
    ...(message ? { message } : {}),
  };
}

function decodeEvents(input: ReadonlyArray<OtlpSpanEvent>): ReadonlyArray<TraceRecordEvent> {
  return input.map((current) => ({
    name: current.name,
    timeUnixNano: current.timeUnixNano,
    attributes: decodeAttributes(current.attributes),
  }));
}

function decodeLinks(input: ReadonlyArray<OtlpSpanLink>): ReadonlyArray<TraceRecordLink> {
  return input.flatMap((current) => {
    const traceId = current.traceId;
    const spanId = current.spanId;
    return {
      traceId,
      spanId,
      attributes: decodeAttributes(current.attributes),
    };
  });
}

function decodeAttributes(
  input: ReadonlyArray<OtlpResource.KeyValue>,
): Readonly<Record<string, unknown>> {
  const entries: Record<string, unknown> = {};

  for (const attribute of input) {
    entries[attribute.key] = decodeValue(attribute.value);
  }

  return truncateTraceAttributes(compactTraceAttributes(entries));
}

function decodeValue(input: OtlpResource.AnyValue | null | undefined): unknown {
  if (input == null) {
    return null;
  }
  if ("stringValue" in input) {
    return input.stringValue;
  }
  if ("boolValue" in input) {
    return input.boolValue;
  }
  if ("intValue" in input) {
    return input.intValue;
  }
  if ("doubleValue" in input) {
    return input.doubleValue;
  }
  if ("bytesValue" in input) {
    return input.bytesValue;
  }
  if (input.arrayValue) {
    return input.arrayValue.values.map((entry) => decodeValue(entry));
  }
  if (input.kvlistValue) {
    return decodeAttributes(input.kvlistValue.values);
  }
  return null;
}

function normalizeSpanKind(input: number): OtlpTraceRecord["kind"] {
  return SPAN_KIND_MAP[input] || "internal";
}

function parseBigInt(input: string): bigint {
  try {
    return BigInt(input);
  } catch {
    return 0n;
  }
}

/**
 * Parses the `OTEL_EXPORTER_OTLP_HEADERS` wire format used by
 * `T3CODE_OTLP_HEADERS`: W3C Baggage `key=value` pairs joined by commas, with
 * percent-encoded values. Each pair splits at its first `=` so an encoded or
 * literal `=` inside a value survives, and whitespace around the separators is
 * ignored.
 */
export const OtlpHeadersFromString = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Record(Schema.String, Schema.String),
    SchemaTransformation.transformEffect({
      decode: (input) => {
        const headers: Record<string, string> = {};
        for (const pair of input.split(",")) {
          if (pair.trim() === "") {
            continue;
          }
          const separator = pair.indexOf("=");
          const key = separator === -1 ? "" : pair.slice(0, separator).trim();
          if (key === "") {
            return Effect.fail(
              new SchemaIssue.InvalidValue({
                message: `Expected key=value but received ${JSON.stringify(pair.trim())}.`,
              }),
            );
          }
          try {
            headers[key] = decodeURIComponent(pair.slice(separator + 1).trim());
          } catch {
            return Effect.fail(
              new SchemaIssue.InvalidValue({
                message: `Header ${JSON.stringify(key)} has a malformed percent-encoded value.`,
              }),
            );
          }
        }
        return Effect.succeed(headers);
      },
      encode: (headers) =>
        Effect.succeed(
          Object.entries(headers)
            .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
            .join(","),
        ),
    }),
  ),
);
