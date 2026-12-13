import * as NodeOS from "node:os";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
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
