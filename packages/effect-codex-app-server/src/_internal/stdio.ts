import * as NodeOS from "node:os";
import * as Cause from "effect/Cause";
import * as Channel from "effect/Channel";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import * as CodexError from "../errors.ts";

const encoder = new TextEncoder();

export const makeChildStdio = (handle: ChildProcessSpawner.ChildProcessHandle) =>
  Stdio.make({
    args: Effect.succeed([]),
    stdin: handle.stdout,
    stdout: () =>
      Sink.mapInput(handle.stdin, (chunk: string | Uint8Array) =>
        typeof chunk === "string" ? encoder.encode(chunk) : chunk,
      ),
    stderr: () => Sink.drain,
  });

export const makeInMemoryStdio = Effect.fn("makeInMemoryStdio")(function* () {
  const input = yield* Queue.unbounded<Uint8Array, Cause.Done<void>>();
  const output = yield* Queue.unbounded<string>();
  const decoder = new TextDecoder();

  return {
    stdio: Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.fromQueue(input),
      stdout: () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Queue.offer(
            output,
            typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }),
          ),
        ),
      stderr: () => Sink.drain,
    }),
    input,
    output,
  };
});

type ChildProcessTerminationHandle = Pick<
  ChildProcessSpawner.ChildProcessHandle,
  "exitCode" | "pid"
>;

export const makeTerminationError = (
  handle: ChildProcessTerminationHandle,
  diagnosis: Effect.Effect<
    CodexError.CodexAppServerProcessExitedError["diagnosis"]
  > = Effect.succeed(undefined),
): Effect.Effect<CodexError.CodexAppServerError> =>
  Effect.matchEffect(handle.exitCode, {
    onFailure: (cause): Effect.Effect<CodexError.CodexAppServerError> => {
      // The Node spawner reports signal exits as a platform failure with the command in its path.
      const error = cause.reason.cause;
      const name =
        error instanceof Error
          ? /^Process interrupted due to receipt of signal: '(SIG[A-Z0-9]+)'$/u.exec(
              error.message,
            )?.[1]
          : undefined;
      if (name && Object.hasOwn(NodeOS.constants.signals, name)) {
        const signal = NodeOS.constants.signals[name as NodeJS.Signals];
        return Effect.succeed(
          new CodexError.CodexAppServerProcessExitedError({ signal, pid: handle.pid }),
        );
      }
      return Effect.succeed(
        new CodexError.CodexAppServerTransportError({
          operation: "read-process-exit-status",
          pid: handle.pid,
          cause,
        }),
      );
    },
    onSuccess: (code) =>
      Effect.map(
        diagnosis,
        (reason) =>
          new CodexError.CodexAppServerProcessExitedError({
            code,
            pid: handle.pid,
            diagnosis: reason,
          }),
      ),
  });

/**
 * Runs `f` on everything the stream emits, until the stream ends or `end` completes. Work already
 * started is finished, with one more chunk if it had arrived by then.
 *
 * `Stream.interruptWhen` means the same, but hands every chunk from one fiber to another. For an
 * agent that streams its answer, that costs more than reading the line. (Also in effect-acp.)
 */
export const runForEachUntil = <A, E, R, E2, R2>(
  stream: Stream.Stream<A, E, R>,
  end: Effect.Effect<void>,
  f: (value: A) => Effect.Effect<void, E2, R2>,
): Effect.Effect<void, E | E2, R | R2> =>
  Effect.suspend(() => {
    let handling = false;
    let ended = false;
    let readLast = false;
    const idle = Latch.makeUnsafe(false);
    const read = Stream.toChannel(stream).pipe(
      Channel.runForEachWhile((chunk) => {
        handling = true;
        return Effect.map(
          chunk.length === 1 ? f(chunk[0]) : Effect.forEach(chunk, f, { discard: true }),
          () => {
            handling = false;
            if (!ended) return true;
            if (readLast) return false;
            readLast = true;
            idle.openUnsafe();
            return true;
          },
        );
      }),
    );
    const stop = Effect.gen(function* () {
      yield* end;
      ended = true;
      if (!handling) return;
      yield* idle.await;
      // This continues inside the reader's own step. Let the reader look for that last chunk first.
      yield* Effect.yieldNow;
      // The last chunk ends the reader itself.
      if (handling) return yield* Effect.never;
    });
    return Effect.raceFirst(read, stop);
  });
