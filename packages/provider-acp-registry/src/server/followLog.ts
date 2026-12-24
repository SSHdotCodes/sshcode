import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as PlatformError from "effect/PlatformError";

const READ_BYTES = 256 * 1024;

/**
 * The lines a program adds to its log from now on, for programs that write down what they wait for
 * and do not tell their client. Each run of the returned effect gives the complete lines since the
 * last one; of a longer stretch only the end. `file` may name another file later (a new hour's log),
 * or fail while there is none.
 */
export const followLogLines = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  file: Effect.Effect<string, PlatformError.PlatformError>,
) {
  const sizeOf = (path: string) => Effect.map(fs.stat(path), (stat) => Number(stat.size));
  let current = yield* Effect.orElseSucceed(file, () => undefined);
  let offset = current === undefined ? 0 : yield* Effect.orElseSucceed(sizeOf(current), () => 0);

  return Effect.gen(function* () {
    const path = yield* file;
    const end = yield* sizeOf(path);
    // Another file, or the same one started over because it was full.
    if (path !== current || end < offset) offset = 0;
    current = path;
    const start = Math.max(offset, end - READ_BYTES);
    if (end === start) return [];
    const text = yield* Effect.scoped(
      Effect.gen(function* () {
        const log = yield* fs.open(path);
        yield* log.seek(BigInt(start), "start");
        const bytes = new Uint8Array(end - start);
        return bytes.subarray(0, Number(yield* log.read(bytes)));
      }),
    );
    const complete = text.lastIndexOf(10) + 1;
    offset = start + complete;
    return new TextDecoder().decode(text.subarray(0, complete)).split("\n");
  });
});
