import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import type * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

export const ANTIGRAVITY_FRAMING_NOTE =
  "SSHCode note: your previous reply ran past its end with text written as if messages had arrived, or repeating your instructions. None of that was received. Disregard it.";

/** A native session can disappear from memory between the cut and its next prompt. */
export function makeAntigravityFramingNote(input: {
  readonly stateDir: string;
  readonly instanceId: string;
  readonly crypto: Crypto.Crypto;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const gate = Semaphore.makeUnsafe(1);
  const reserved = new Map<string, string>();
  const encoder = new TextEncoder();
  const fileFor = (sessionId: string) =>
    input.crypto
      .digest("SHA-256", encoder.encode(JSON.stringify([input.instanceId, sessionId])))
      .pipe(
        Effect.map((digest) =>
          input.path.join(
            input.stateDir,
            "antigravity-framing-notes",
            Buffer.from(digest).toString("hex"),
          ),
        ),
      );
  const read = (filePath: string) =>
    input.fileSystem
      .readFileString(filePath)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
  const write = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, input.fileSystem),
      Effect.provideService(Path.Path, input.path),
    );

  return {
    recordCut: (sessionId: string, messageId: string) =>
      gate
        .withPermit(
          Effect.gen(function* () {
            const filePath = yield* fileFor(sessionId);
            const state = yield* read(filePath);
            const pending = `pending:${messageId}`;
            if (state !== pending && state !== `delivered:${messageId}`)
              yield* write(filePath, pending);
          }),
        )
        .pipe(
          Effect.catch(() => Effect.logWarning("Could not save Antigravity's framing correction")),
        ),

    reserveNote: (sessionId: string) =>
      gate
        .withPermit(
          Effect.gen(function* () {
            const filePath = yield* fileFor(sessionId);
            const state = yield* read(filePath);
            if (
              state === undefined ||
              !state.startsWith("pending:") ||
              reserved.get(filePath) === state
            )
              return undefined;
            reserved.set(filePath, state);
            return {
              text: ANTIGRAVITY_FRAMING_NOTE,
              delivered: gate
                .withPermit(
                  Effect.gen(function* () {
                    if ((yield* read(filePath)) === state)
                      yield* write(filePath, `delivered:${state.slice("pending:".length)}`);
                  }),
                )
                .pipe(
                  Effect.catch(() =>
                    Effect.logWarning("Could not acknowledge Antigravity's framing correction"),
                  ),
                ),
              release: Effect.sync(() => {
                if (reserved.get(filePath) === state) reserved.delete(filePath);
              }),
            };
          }),
        )
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("Could not read Antigravity's framing correction").pipe(
              Effect.as(undefined),
            ),
          ),
        ),
  };
}
