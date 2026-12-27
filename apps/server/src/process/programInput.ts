import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/**
 * Hands a program its whole input, and ends with the program at the latest: when one exits in the
 * moment its input is closed, Node drops that stream without reporting an end or an error, and a
 * wait for those alone lasts until the time limit.
 */
export const writeProgramInput = (
  child: Pick<ChildProcessSpawner.ChildProcessHandle, "stdin" | "exitCode">,
  text: string,
) =>
  Stream.run(Stream.encodeText(Stream.make(text)), child.stdin).pipe(
    Effect.raceFirst(Effect.ignore(child.exitCode)),
  );
