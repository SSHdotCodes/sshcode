import { ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

const FILE = "close-after-run.json";

/** A chat whose agent asked, mid-turn, to be settled or archived when the turn completes. */
const CloseAfterRun = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  runId: RunId,
  action: Schema.Literals(["settle", "archive"]),
});
export type CloseAfterRun = typeof CloseAfterRun.Type;

const File = Schema.fromJsonString(Schema.Array(CloseAfterRun));
const decodeFile = Schema.decodeUnknownEffect(File);
const encodeFile = Schema.encodeEffect(File);

/**
 * Keeps those requests over a restart: the agent was told it happens, and nobody asks again.
 * Without a state folder (tests) nothing is kept.
 */
export const make = Effect.gen(function* () {
  const services = Option.all({
    config: yield* Effect.serviceOption(ServerConfig.ServerConfig),
    fs: yield* Effect.serviceOption(FileSystem.FileSystem),
    path: yield* Effect.serviceOption(Path.Path),
  });
  if (Option.isNone(services)) {
    return { saved: [], remember: () => Effect.void, forget: () => Effect.void };
  }
  const { config, fs, path } = services.value;
  const filePath = path.join(config.stateDir, FILE);
  const saved = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeFile),
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed([]) : Effect.fail(error),
    }),
    Effect.catch((cause) =>
      Effect.logWarning("chats to close after their turn could not be read", { cause }).pipe(
        Effect.as([] as ReadonlyArray<CloseAfterRun>),
      ),
    ),
  );
  const entries = new Map(saved.map((entry) => [entry.threadId, entry]));
  const writes = yield* Semaphore.make(1);
  const save = Effect.suspend(() => encodeFile([...entries.values()])).pipe(
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    writes.withPermits(1),
    Effect.catch((cause) =>
      Effect.logWarning("chats to close after their turn could not be saved", { cause }),
    ),
  );
  return {
    /** What was still waiting when the server stopped. */
    saved,
    remember: (entry: CloseAfterRun) =>
      Effect.suspend(() => {
        entries.set(entry.threadId, entry);
        return save;
      }),
    forget: (entry: CloseAfterRun) =>
      Effect.suspend(() => {
        // A later request of the same chat stays.
        if (entries.get(entry.threadId) !== entry) return Effect.void;
        entries.delete(entry.threadId);
        return save;
      }),
  };
});
