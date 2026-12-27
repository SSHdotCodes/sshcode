/**
 * PiRpc — stdio JSONL transport for the Pi coding agent's RPC mode.
 *
 * Spawns `pi --mode rpc` and speaks Pi's line-delimited JSON protocol:
 * requests go to stdin as `{"type": "...", "id": "..."}` records, responses
 * come back as `{"type": "response", "id": ..., "success": ...}` and are
 * correlated by `id`; every other stdout record is a session event and is
 * surfaced on the `events` queue in arrival order.
 *
 * Framing follows Pi's spec: LF-delimited only, with a trailing `\r`
 * stripped. Lines are split manually (never with `readline`, which also
 * splits on U+2028/U+2029 and would corrupt frames). Lines that are no
 * records are dropped with a debug log, so a chatty extension cannot take the
 * session down. A record that arrived cut or damaged ends the transport: a
 * request or a turn could wait for it forever.
 *
 * Used by `PiAdapterV2` for sessions and by `PiTextGeneration` /
 * `PiProvider` for ephemeral one-shot processes.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { isRejectedLaunch, UNREADABLE_OUTPUT } from "@t3tools/provider-core/server/failure";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
} from "@t3tools/shared/toolOutput";

export class PiRpcError extends Schema.TaggedError<PiRpcError>()("PiRpcError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  /** The process ended because it did not know an option it was started with. */
  rejectedLaunch: Schema.optional(Schema.Boolean),
  /** Which of the user's extensions kept the process from starting, and why. */
  brokenExtension: Schema.optional(Schema.String),
  /** How the process ended, when that is known. */
  ended: Schema.optional(
    Schema.Union([
      Schema.Struct({ signal: Schema.String }),
      Schema.Struct({ code: Schema.Number }),
    ]),
  ),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Pi RPC ${this.operation} failed${this.detail === undefined ? "" : `: ${this.detail}`}.`;
  }
}

const isPiRpcError = Schema.is(PiRpcError);

export class PiRpcTimeoutError extends Schema.TaggedError<PiRpcTimeoutError>()(
  "PiRpcTimeoutError",
  {
    operation: Schema.String,
    timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  },
) {
  override get message(): string {
    return `Pi RPC ${this.operation} failed: timed out after ${this.timeoutMs}ms.`;
  }
}

export function piExtensionDisplayName(extensionPath: string | undefined): string {
  if (extensionPath === undefined) return "Pi extension";
  const normalized = extensionPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const name = normalized.slice(normalized.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
  return name.length === 0 ? "Pi extension" : name;
}

export type PiRpcRecord = Record<string, unknown>;

export function piRecordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}

export function piRecordString(input: unknown, key: string): string | undefined {
  const value = piRecordField(input, key);
  return Predicate.isString(value) ? value : undefined;
}

export function piRecordNumber(input: unknown, key: string): number | undefined {
  const value = piRecordField(input, key);
  return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
}

/** Both sides of a Pi model selection can contain a slash. */
export function isAmbiguousPiModel(slug: string): boolean {
  return slug.indexOf("/") !== slug.lastIndexOf("/");
}

export function findReportedPiModel(slug: string, models: Iterable<unknown>) {
  for (const model of models) {
    const provider = piRecordString(model, "provider");
    const modelId = piRecordString(model, "id");
    if (provider && modelId && `${provider}/${modelId}` === slug) return { provider, modelId };
  }
  return undefined;
}

/**
 * Splits a `provider/model` slug into the two fields `set_model` expects.
 * Returns null for slugs without a usable separator so callers can reject the
 * selection instead of silently leaving Pi on its configured default.
 */
export function parsePiModelSlug(
  slug: string,
  defaultProvider?: string,
): { provider: string; modelId: string } | null {
  const separator = slug.indexOf("/");
  if (separator === -1 && defaultProvider && slug.length > 0) {
    return { provider: defaultProvider, modelId: slug };
  }
  if (separator <= 0 || separator === slug.length - 1) return null;
  return { provider: slug.slice(0, separator), modelId: slug.slice(separator + 1) };
}

export interface PiRpcSpawnOptions {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  /** Distinguish a requested kill from an unexpected process exit. */
  readonly onTerminate?: () => void;
}

export interface PiRpcConnection {
  /** Fire-and-forget write (used for `extension_ui_response`). */
  readonly send: (record: PiRpcRecord) => Effect.Effect<void, PiRpcError>;
  /**
   * Correlated request: assigns an `id`, waits for the matching response
   * record, and returns its `data` (undefined when the command carries none).
   * Fails on `success: false`, transport death, or timeout.
   */
  readonly request: (
    record: PiRpcRecord,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, PiRpcError | PiRpcTimeoutError>;
  /** Enqueues the request under the caller's lock. Its reply can be awaited outside it. */
  readonly beginRequest: (
    record: PiRpcRecord,
    timeoutMs?: number,
  ) => Effect.Effect<
    Effect.Effect<unknown, PiRpcError | PiRpcTimeoutError>,
    PiRpcError,
    Scope.Scope
  >;
  /**
   * Session events (every non-response stdout record) in arrival order. The
   * full queue is exposed so consumers can append order-preserving synthetic
   * records of their own (see PiAdapterV2's settle probe).
   */
  readonly events: Queue.Queue<PiRpcRecord, PiRpcError>;
  /** Resolves when the process has exited, with its exit code. */
  readonly exited: Effect.Effect<number, PiRpcError>;
  /**
   * Kill the pi process group immediately (SIGTERM, grace, SIGKILL). Used by
   * Stop-with-restart when the process may be wedged and `abort` cannot be
   * trusted to land. The transport fails and the session manager respawns a
   * fresh process on the next turn.
   */
  readonly terminate: Effect.Effect<void>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const TERMINATION_GRACE = Duration.seconds(1);

interface PendingPiRequest {
  readonly deferred: Deferred.Deferred<unknown, PiRpcError>;
}

// MCP completion events carry images in both model content and the script
// CallToolResult. Allow the shared image budget twice, plus bounded JSON/text
// overhead, before dropping an extension's oversized record.
const MAX_PI_RECORD_CHARS =
  2 * MAX_TOOL_OUTPUT_IMAGES * MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 8 * 1024 * 1024;

function makeJsonlFramer() {
  let buffer = "";
  let dropping = false;
  return (chunk: string): ReadonlyArray<string> => {
    const lines: string[] = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        if (buffer.length + end - start > MAX_PI_RECORD_CHARS) {
          buffer = "";
          dropping = true;
        } else {
          buffer += chunk.slice(start, end);
        }
      }
      if (newline < 0) break;
      if (!dropping && buffer.length > 0) {
        lines.push(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
      }
      buffer = "";
      dropping = false;
      start = newline + 1;
    }
    return lines;
  };
}

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeJsonLine = Schema.decodeSync(UnknownFromJsonString);
const encodeJsonLine = Schema.encodeSync(UnknownFromJsonString);

const PI_ERROR_DETAIL_MAX_CHARS = 200;

/**
 * Bounded, human-readable summary of a failed response's `error` payload.
 * The untruncated value stays on the error's `cause`, so `message` never
 * carries unbounded remote text while logs keep something diagnostic.
 */
function summarizePiError(error: unknown): string {
  const text = typeof error === "string" ? error : JSON.stringify(error);
  if (text === undefined) return "unknown error";
  return text.length > PI_ERROR_DETAIL_MAX_CHARS
    ? `${text.slice(0, PI_ERROR_DETAIL_MAX_CHARS)}…`
    : text;
}

/**
 * Stdout closure is not enough to diagnose an early crash: Pi 0.84+ can exit
 * 1 on import before writing any protocol line. The numeric exit code is
 * sanitized; stderr stays out of public details because it can carry
 * credentials or prompt text.
 */
function describePiStdoutClosure(exitCode?: number): string {
  if (exitCode === undefined || !Number.isFinite(exitCode)) {
    return "pi process closed stdout";
  }
  return `pi process exited with code ${exitCode}`;
}

/** Pi ends right away when it cannot load one extension, and names it only in its error output. */
function findBrokenPiExtension(errorOutput: string): string | undefined {
  const found =
    /Failed to load extension "([^"\n]+)": (?:Failed to load extension: )?([^\n]+)/.exec(
      errorOutput,
    );
  return found === null
    ? undefined
    : `its extension “${piExtensionDisplayName(found[1])}” did not load: ${found[2]!.slice(0, 300).replace(/\.$/, "")}`;
}

/** The spawner reports a crash or a kill as a failure that names the signal, not as an exit code. */
function piSignal(error: PlatformError.PlatformError): string | undefined {
  return /'(SIG[A-Z0-9]+)'/.exec(String(error.reason.cause))?.[1];
}

/** What a turn that ended with its process says about it. */
export function describePiEnd(program: string, error: unknown): string {
  if (isPiRpcError(error) && error.detail === UNREADABLE_OUTPUT) return UNREADABLE_OUTPUT;
  const ended = isPiRpcError(error) ? error.ended : undefined;
  if (ended === undefined) return `${program} process exited unexpectedly.`;
  return "signal" in ended
    ? `${program} was killed by signal ${ended.signal}.`
    : `${program} process exited unexpectedly with code ${ended.code}.`;
}

/**
 * The start of a record that something waits for. What an update said comes again in the record
 * that ends it. A bare `{` is an object an extension printed over several lines.
 */
const RECORD_START = /^\s*\{\s*"(?!type"\s*:\s*"(?:message|tool_execution)_update")/u;

function parsePiRecord(line: string): PiRpcRecord | undefined {
  try {
    const parsed: unknown = decodeJsonLine(line);
    return Predicate.isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export const makePiRpcConnection = Effect.fnUntraced(function* (options: PiRpcSpawnOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;

  const spawnCommand = yield* resolveSpawnCommand(options.command, [...options.args], {
    env: options.env,
  }).pipe(Effect.mapError((cause) => new PiRpcError({ operation: "spawn", cause })));
  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: options.env,
        extendEnv: false,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
        forceKillAfter: TERMINATION_GRACE,
      }),
    )
    .pipe(Effect.mapError((cause) => new PiRpcError({ operation: "spawn", cause })));

  // The spawner waits for the process group, including children that outlive the leader.
  const terminateProcess = yield* Effect.cached(
    Effect.suspend(() => {
      options.onTerminate?.();
      return child.kill({ forceKillAfter: TERMINATION_GRACE }).pipe(Effect.ignore);
    }),
  );

  const pendingRequests = new Map<string, PendingPiRequest>();
  const events = yield* Queue.unbounded<PiRpcRecord, PiRpcError>();
  const outgoing = yield* Queue.unbounded<Uint8Array, PiRpcError>();
  const transportDown = yield* Deferred.make<never, PiRpcError>();
  const exitDeferred = yield* Deferred.make<number, PiRpcError>();
  const stderrClosed = yield* Deferred.make<void>();
  let stderrTail = "";
  let answered = false;
  let nextRequestId = 0;

  const exitError = (code: number) => {
    const brokenExtension = answered ? undefined : findBrokenPiExtension(stderrTail);
    return new PiRpcError({
      operation: "read",
      detail: describePiStdoutClosure(code),
      ...(Number.isFinite(code) ? { ended: { code } } : {}),
      ...(!answered && isRejectedLaunch(code, stderrTail) ? { rejectedLaunch: true } : {}),
      ...(brokenExtension === undefined ? {} : { brokenExtension }),
    });
  };

  const failTransport = (error: PiRpcError) =>
    Effect.gen(function* () {
      const claimed = yield* Deferred.fail(transportDown, error);
      if (!claimed) return;
      for (const [key, pending] of pendingRequests) {
        pendingRequests.delete(key);
        yield* Deferred.fail(pending.deferred, error);
      }
      // Closing `outgoing` is what makes `send` non-racy: once the writer is
      // gone every later offer is refused rather than silently buffered.
      yield* Queue.fail(outgoing, error);
      yield* Queue.fail(events, error);
    });

  // A pipe of a process that ended breaks before its exit is reported, so wait briefly for the exit.
  const failWithExitOr = (fallback: PiRpcError) =>
    Deferred.await(exitDeferred).pipe(
      Effect.map(exitError),
      Effect.catch((error) => Effect.succeed(error)),
      // On a busy computer the exit is reported over 250 ms after the pipe breaks.
      Effect.timeoutOrElse({
        duration: "2 seconds",
        orElse: () => Effect.succeed(fallback),
      }),
      // Adapter tests run under TestClock. A planned stdout close
      // without an exit, for example Stop-with-restart, must not wait
      // on that clock or the transport never fails.
      Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
      Effect.flatMap(failTransport),
    );

  const routeRecord = (record: PiRpcRecord) =>
    Effect.gen(function* () {
      answered = true;
      if (record["type"] === "response" && typeof record["id"] === "string") {
        const pending = pendingRequests.get(record["id"]);
        if (pending !== undefined) {
          pendingRequests.delete(record["id"]);
          if (record["success"] === true) {
            yield* Deferred.succeed(pending.deferred, record["data"]);
          } else {
            yield* Deferred.fail(
              pending.deferred,
              new PiRpcError({
                operation: String(record["command"] ?? "request"),
                detail: summarizePiError(record["error"]),
                ...(record["error"] === undefined ? {} : { cause: record["error"] }),
              }),
            );
          }
        }
        // A timed-out request can still receive its reply. The event pump owns id-less replies.
        return;
      }
      yield* Queue.offer(events, record);
    });

  // Watch exit before the reader so an immediate crash can populate
  // `exitDeferred` before stdout-close diagnosis runs.
  yield* child.exitCode.pipe(
    Effect.matchEffect({
      onFailure: (cause) => {
        const signal = piSignal(cause);
        return Deferred.fail(
          exitDeferred,
          new PiRpcError({
            operation: "read",
            detail:
              signal === undefined ? "pi process exited" : `pi process was killed by ${signal}`,
            ...(signal === undefined ? {} : { ended: { signal } }),
            cause,
          }),
        );
      },
      onSuccess: (code) =>
        // Why it ended can still be in the pipe, which a descendant may keep open.
        Deferred.await(stderrClosed).pipe(
          Effect.timeoutOption("100 millis"),
          Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
          Effect.andThen(Deferred.succeed(exitDeferred, Number(code))),
        ),
    }),
    // A descendant can keep stdout open after Pi exits. Allow final records
    // to drain, then fail transport even when EOF never arrives.
    Effect.andThen(Effect.sleep("1 second")),
    Effect.andThen(
      Deferred.await(exitDeferred).pipe(
        Effect.matchEffect({
          onFailure: failTransport,
          onSuccess: (code) => failTransport(exitError(code)),
        }),
      ),
    ),
    Effect.forkIn(scope),
  );

  // Reader: decode stdout into LF-delimited JSON records.
  yield* Effect.gen(function* () {
    const frame = makeJsonlFramer();
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          const lines = frame(chunk);
          for (const line of lines) {
            const record = parsePiRecord(line);
            if (record === undefined) {
              if (RECORD_START.test(line))
                return yield* new PiRpcError({ operation: "read", detail: UNREADABLE_OUTPUT });
              yield* Effect.logDebug("Dropping non-JSON pi stdout line.", {
                lineLength: line.length,
              });
              continue;
            }
            yield* routeRecord(record);
          }
        }),
      ),
    );
    for (const line of frame("\n")) {
      const trailing = parsePiRecord(line);
      if (trailing !== undefined) yield* routeRecord(trailing);
    }
  }).pipe(
    Effect.matchCauseEffect({
      onFailure: (cause) => {
        const error = Cause.squash(cause);
        // Nobody reads the process from here on, so it must not go on working.
        return failTransport(
          isPiRpcError(error) ? error : new PiRpcError({ operation: "read", cause }),
        ).pipe(Effect.andThen(terminateProcess));
      },
      onSuccess: () =>
        failWithExitOr(new PiRpcError({ operation: "read", detail: describePiStdoutClosure() })),
    }),
    Effect.forkIn(scope),
  );

  // Surface stderr as debug logs; pi reserves stdout for the protocol.
  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-4_096);
      return chunk.trim().length === 0
        ? Effect.void
        : // Length only: pi's stderr is unbounded remote output and can carry
          // credentials or prompt text, so it never enters a log annotation.
          Effect.logDebug("pi stderr", { stderrLength: chunk.length });
    }),
    Effect.ignore,
    Effect.ensuring(Deferred.succeed(stderrClosed, undefined)),
    Effect.forkIn(scope),
  );

  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(child.stdin),
    // Writing to a process that already exited fails with EPIPE; report the exit.
    Effect.catchCause((cause) => failWithExitOr(new PiRpcError({ operation: "write", cause }))),
    Effect.forkIn(scope),
  );

  const send = (record: PiRpcRecord): Effect.Effect<void, PiRpcError> =>
    Effect.gen(function* () {
      const accepted = yield* Queue.offer(
        outgoing,
        new TextEncoder().encode(`${encodeJsonLine(record)}\n`),
      );
      // A refused offer means `failTransport` already closed the queue, so the
      // write can never land; surface the transport error instead of
      // reporting a success the caller cannot rely on.
      if (!accepted) {
        return yield* Deferred.await(transportDown);
      }
    });

  const beginRequest: PiRpcConnection["beginRequest"] = (
    record,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ) =>
    Effect.gen(function* () {
      const id = `t3-${nextRequestId++}`;
      const deferred = yield* Deferred.make<unknown, PiRpcError>();
      yield* Effect.acquireRelease(
        Effect.sync(() => pendingRequests.set(id, { deferred })),
        () =>
          Effect.sync(() => {
            pendingRequests.delete(id);
          }),
      );
      yield* send({ ...record, id });
      // Raced against the transport: a death that lands after this request was
      // registered (or between `send`'s check and its enqueue) would otherwise
      // leave the caller waiting out the full timeout for a reply that is
      // never coming.
      return Effect.raceFirst(Deferred.await(deferred), Deferred.await(transportDown)).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(timeoutMs),
          orElse: () =>
            Effect.fail(
              new PiRpcTimeoutError({
                operation: String(record["type"] ?? "request"),
                timeoutMs,
              }),
            ),
        }),
      );
    });

  return {
    send,
    beginRequest,
    request: (record, timeoutMs?: number) =>
      Effect.scoped(Effect.flatten(beginRequest(record, timeoutMs))),
    events,
    exited: Deferred.await(exitDeferred),
    terminate: failTransport(
      new PiRpcError({ operation: "terminate", detail: "pi process was stopped" }),
    ).pipe(Effect.andThen(terminateProcess), Effect.ignore, Effect.uninterruptible),
  } satisfies PiRpcConnection;
});
