import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

/**
 * High-frequency client spans that are forwarded only when they fail (not
 * interrupt), take at least `ROUTINE_CLIENT_TRACE_SPAN_MIN_DURATION_MS`, carry
 * a log line, or contain a span that is forwarded (so its parent id still
 * resolves). Each batch that is forwarded is a request and a file write.
 */
export const ROUTINE_CLIENT_TRACE_SPANS: ReadonlySet<string> = new Set([
  "EnvironmentRegistry.withLeaseLock",
  "EnvironmentRegistry.getEntry",
  "EnvironmentRegistry.acquireSupervisor",
  "EnvironmentRegistry.run",
  "EnvironmentRpc.currentSession",
  "EnvironmentRpc.request",
  "EnvironmentRpc.authorize",
  "EnvironmentThreadState.applyEventsLocked",
  "EnvironmentThreadState.applyItems",
  "EnvironmentShellState.applyItems",
  // What every open window asks for by itself, all day.
  "web.backgroundActivity.report",
  "web.backgroundActivity.reportEnvironment",
  "server.reportClientActivity",
]);

export const ROUTINE_CLIENT_TRACE_SPAN_MIN_DURATION_MS = 50;

/**
 * Wraps a span so it reaches `inner.end` (and the exporter) only when kept.
 * Non-routine spans under a routine ancestor are wrapped too, to pass "a
 * descendant was kept" up the chain. A descendant that ends after its routine
 * ancestor already did (a detached fork) cannot be covered.
 */
class FilteredSpan implements Tracer.Span {
  readonly _tag = "Span";
  readonly name: string;
  readonly parent: Option.Option<Tracer.AnySpan>;
  readonly annotations: Tracer.Span["annotations"];
  readonly links: Array<Tracer.SpanLink>;
  readonly sampled: boolean;
  readonly kind: Tracer.SpanKind;
  status: Tracer.SpanStatus;

  private readonly inner: Tracer.Span;
  private readonly routine: boolean;
  private readonly minDurationNanos: bigint;
  private hasKeptDescendant = false;
  private hasEvent = false;

  constructor(
    options: Parameters<Tracer.Tracer["span"]>[0],
    inner: Tracer.Span,
    routine: boolean,
    minDurationNanos: bigint,
  ) {
    this.inner = inner;
    this.routine = routine;
    this.minDurationNanos = minDurationNanos;
    this.name = inner.name;
    this.parent = options.parent;
    this.annotations = options.annotations;
    this.links = [...options.links];
    this.sampled = inner.sampled;
    this.kind = inner.kind;
    this.status = {
      _tag: "Started",
      startTime: options.startTime,
    };
  }

  get spanId(): string {
    return this.inner.spanId;
  }

  get traceId(): string {
    return this.inner.traceId;
  }

  get attributes(): ReadonlyMap<string, unknown> {
    return this.inner.attributes;
  }

  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    const durationNanos = endTime - this.status.startTime;
    this.status = {
      _tag: "Ended",
      startTime: this.status.startTime,
      endTime,
      exit,
    };
    const isFailure = Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause);
    if (
      this.routine &&
      !this.hasKeptDescendant &&
      !this.hasEvent &&
      !isFailure &&
      durationNanos < this.minDurationNanos
    ) {
      return;
    }
    this.inner.end(endTime, exit);
    if (this.parent._tag === "Some" && this.parent.value instanceof FilteredSpan) {
      this.parent.value.hasKeptDescendant = true;
    }
  }

  attribute(key: string, value: unknown): void {
    this.inner.attribute(key, value);
  }

  event(name: string, startTime: bigint, attributes?: Record<string, unknown>): void {
    this.hasEvent = true;
    this.inner.event(name, startTime, attributes);
  }

  addLinks(links: ReadonlyArray<Tracer.SpanLink>): void {
    this.links.push(...links);
    this.inner.addLinks(links);
  }
}

/**
 * Wraps a tracer so routine spans only reach `inner.end` (and thus OTLP export)
 * on non-interrupt failure, when their duration is at least `minDurationMs`, or
 * when a descendant was exported (children end first, so the decision is made
 * when the routine span ends).
 */
export function filterRoutineSpans(
  tracer: Tracer.Tracer,
  options: {
    readonly routineSpanNames?: ReadonlySet<string>;
    readonly minDurationMs?: number;
  } = {},
): Tracer.Tracer {
  const routineSpanNames = options.routineSpanNames ?? ROUTINE_CLIENT_TRACE_SPANS;
  const minDurationNanos = BigInt(
    Math.round((options.minDurationMs ?? ROUTINE_CLIENT_TRACE_SPAN_MIN_DURATION_MS) * 1_000_000),
  );
  return Tracer.make({
    span(spanOptions) {
      const inner = tracer.span(spanOptions);
      const routine = routineSpanNames.has(spanOptions.name);
      const underFilteredSpan =
        spanOptions.parent._tag === "Some" && spanOptions.parent.value instanceof FilteredSpan;
      if (!routine && !underFilteredSpan) {
        return inner;
      }
      return new FilteredSpan(spanOptions, inner, routine, minDurationNanos);
    },
    ...(tracer.context ? { context: tracer.context } : {}),
  });
}

let delegate: Tracer.Tracer | null = null;

/**
 * Points the installed tracer at the exporter `configureClientTracing` just built,
 * or at nothing while no exporter is configured.
 */
export function setDelegate(next: Tracer.Tracer | null): void {
  delegate = next === null ? null : filterRoutineSpans(next);
}

export function hasDelegate(): boolean {
  return delegate !== null;
}

/**
 * Installed once when the client runtime is built, before any exporter exists, so
 * client spans keep flowing to whatever exporter is configured later on.
 */
export const layer = Layer.succeed(
  Tracer.Tracer,
  Tracer.make({
    span(options) {
      return delegate?.span(options) ?? new Tracer.NativeSpan(options);
    },
  }),
);

const epochNanos = (performanceMs: number) =>
  BigInt(Math.round((performance.timeOrigin + performanceMs) * 1_000)) * 1_000n;

/**
 * Exports a span that already happened, timed on the page's `performance.now()`
 * clock. Dropped while no exporter is configured.
 */
export function recordSpan(
  name: string,
  startMs: number,
  endMs: number,
  attributes: Readonly<Record<string, unknown>>,
): void {
  if (delegate === null) return;
  const span = delegate.span({
    name,
    parent: Option.none(),
    annotations: Context.empty(),
    links: [],
    startTime: epochNanos(startMs),
    kind: "internal",
    root: true,
    sampled: true,
  });
  for (const [key, value] of Object.entries(attributes)) span.attribute(key, value);
  span.end(epochNanos(endMs), Exit.void);
}
