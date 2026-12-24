import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

/**
 * Reads a small state file at the start of the server. Only a missing file means empty.
 *
 * One that cannot be decoded, after a power cut or from a newer version, is kept beside it as
 * `<name>.unreadable-<time>`, so nothing writes over it. What it held is not taken up again, but
 * failing here would keep the server from starting, and every chat with it. A file that cannot be
 * read or moved aside still fails.
 */
export const loadStateFile = Effect.fn("loadStateFile")(function* <A, E, R>(input: {
  readonly filePath: string;
  readonly decode: (contents: string) => Effect.Effect<A, E, R>;
  readonly empty: A;
  /** Called when a file was set aside: there were records, and nobody knows them. */
  readonly onSetAside?: () => void;
}) {
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(input.filePath).pipe(
    Effect.map(Option.some),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(Option.none<string>()),
    ),
  );
  if (Option.isNone(contents)) return input.empty;
  return yield* input.decode(contents.value).pipe(
    Effect.catch((cause) =>
      Effect.gen(function* () {
        const kept = `${input.filePath}.unreadable-${yield* Clock.currentTimeMillis}`;
        yield* fs.rename(input.filePath, kept);
        input.onSetAside?.();
        yield* Effect.logError("Started without a state file that could not be read", {
          kept,
          cause,
        });
        return input.empty;
      }),
    ),
  );
});
