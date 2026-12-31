import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/**
 * Hands a program its whole input, and ends with the program at the latest: when one exits in the
 * moment its input is closed, Node drops that stream without reporting an end or an error, and a
 * wait for those alone lasts until the time limit.
 */
export const writeProgramInput = Effect.fnUntraced(function* (
  child: Pick<ChildProcessSpawner.ChildProcessHandle, "stdin" | "exitCode">,
  text: string,
) {
  // Node's sink pulls the end of the stream after the last write drains, before
  // waiting for "finish". Only that final wait can safely be cut short by exit.
  let drained = text.length === 0;
  const input = Stream.encodeText(Stream.make(text)).pipe(
    Stream.onEnd(
      Effect.sync(() => {
        drained = true;
      }),
    ),
  );
  yield* Stream.run(input, child.stdin).pipe(Effect.raceFirst(child.exitCode));
  if (!drained) {
    return yield* PlatformError.systemError({
      _tag: "UnexpectedEof",
      module: "ChildProcess",
      method: "writeStdin",
      description: "Process exited before its input drained",
    });
  }
});
