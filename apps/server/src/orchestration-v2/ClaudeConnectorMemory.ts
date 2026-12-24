import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

const SavedLogins = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeLogins = Schema.decodeUnknownEffect(SavedLogins);
const encodeLogins = Schema.encodeEffect(SavedLogins);

/**
 * Which Claude logins (by config folder, "" for the default one) had no claude.ai connector
 * when last seen, so a resumed chat's first message need not be held for connectors that never
 * come. A restart used to forget it, and every chat it continued was held 2.5 s again.
 */
export interface ClaudeConnectorMemory {
  readonly hasNone: (login: string) => boolean;
  readonly remember: (login: string, none: boolean) => Effect.Effect<void>;
}

export class ClaudeConnectorMemoryRef extends Context.Reference<ClaudeConnectorMemory | undefined>(
  "t3/orchestration-v2/ClaudeConnectorMemory",
  { defaultValue: () => undefined },
) {}

export const makeInMemory = (
  logins: ReadonlyArray<string> = [],
  save: (logins: ReadonlyArray<string>) => Effect.Effect<void> = () => Effect.void,
): ClaudeConnectorMemory => {
  const without = new Set(logins);
  return {
    hasNone: (login) => without.has(login),
    remember: (login, none) =>
      Effect.suspend(() => {
        if (without.has(login) === none) return Effect.void;
        if (none) without.add(login);
        else without.delete(login);
        return save([...without]);
      }),
  };
};

/** Keeps the memory in the caches folder; without a readable file it starts empty. */
export const layer = Layer.effect(
  ClaudeConnectorMemoryRef,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
    const filePath = path.join(providerStatusCacheDir, "claude-logins-without-connectors.json");
    const saved = yield* fs.readFileString(filePath).pipe(
      Effect.flatMap(decodeLogins),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    const lock = yield* Semaphore.make(1);
    return makeInMemory(saved, (logins) =>
      encodeLogins(logins).pipe(
        Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        lock.withPermit,
        Effect.tapError(() =>
          Effect.logWarning("Could not save which Claude logins have connectors."),
        ),
        Effect.ignore,
      ),
    );
  }),
);
