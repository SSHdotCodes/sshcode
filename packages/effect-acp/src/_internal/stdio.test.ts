import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import * as AcpError from "../errors.ts";
import { makeTerminationError, runForEachUntil } from "./stdio.ts";

describe("ACP child process termination", () => {
  it.effect("retains the process identifier with the exit code", () =>
    Effect.gen(function* () {
      const error = yield* makeTerminationError({
        pid: ChildProcessSpawner.ProcessId(41),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(7)),
      });

      assert.instanceOf(error, AcpError.AcpProcessExitedError);
      assert.equal(error.pid, 41);
      assert.equal(error.code, 7);
      assert.equal(error.message, "ACP process exited with code 7");
    }),
  );

  it.effect("retains the process identifier and exact exit-status cause", () =>
    Effect.gen(function* () {
      const rootCause = new Error("private process diagnostics");
      const cause = PlatformError.systemError({
        _tag: "Unknown",
        module: "ChildProcess",
        method: "exitCode",
        cause: rootCause,
      });
      const error = yield* makeTerminationError({
        pid: ChildProcessSpawner.ProcessId(42),
        exitCode: Effect.fail(cause),
      });

      assert.instanceOf(error, AcpError.AcpTransportError);
      assert.equal(error.pid, 42);
      assert.strictEqual(error.cause, cause);
      assert.equal(error.message, "ACP transport operation read-process-exit-status failed.");
      assert.notInclude(error.message, rootCause.message);
    }),
  );
});

it.effect("reads everything in order and ends with the stream", () =>
  Effect.gen(function* () {
    const seen: Array<number> = [];
    yield* runForEachUntil(Stream.range(1, 500), Effect.never, (value) =>
      Effect.andThen(
        value % 50 === 0 ? Effect.yieldNow : Effect.void,
        Effect.sync(() => void seen.push(value)),
      ),
    );
    assert.deepEqual(
      seen,
      Array.from({ length: 500 }, (_, index) => index + 1),
    );
  }),
);

it.effect("stops a waiting reader when told to end", () =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<string>();
    const end = yield* Deferred.make<void>();
    const handled = yield* Deferred.make<void>();
    const reading = yield* runForEachUntil(Stream.fromQueue(queue), Deferred.await(end), () =>
      Effect.asVoid(Deferred.succeed(handled, undefined)),
    ).pipe(Effect.forkChild);
    yield* Queue.offer(queue, "first");
    yield* Deferred.await(handled);
    yield* Deferred.succeed(end, undefined);
    assert.isTrue(Exit.isSuccess(yield* Fiber.await(reading)));
  }),
);

it.effect("finishes the line it is on and the one already waiting before it ends", () =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<string>();
    const end = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const seen: Array<string> = [];
    const reading = yield* runForEachUntil(Stream.fromQueue(queue), Deferred.await(end), (line) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        // A slow line must not be cut off by the end that has already come.
        yield* Effect.yieldNow;
        seen.push(line);
      }),
    ).pipe(Effect.forkChild);
    yield* Queue.offer(queue, "current");
    yield* Deferred.await(started);
    yield* Queue.offer(queue, "waiting");
    yield* Deferred.succeed(end, undefined);
    yield* Effect.yieldNow;
    assert.deepEqual(seen, []);
    yield* Deferred.succeed(release, undefined);
    assert.isTrue(Exit.isSuccess(yield* Fiber.await(reading)));
    assert.deepEqual(seen, ["current", "waiting"]);
  }),
);

it.effect("fails with the line that failed and reads no further", () =>
  Effect.gen(function* () {
    const seen: Array<number> = [];
    const error = yield* runForEachUntil(Stream.range(1, 5), Effect.never, (value) =>
      value === 3 ? Effect.fail("broken" as const) : Effect.sync(() => void seen.push(value)),
    ).pipe(Effect.flip);
    assert.strictEqual(error, "broken");
    assert.deepEqual(seen, [1, 2]);
  }),
);
