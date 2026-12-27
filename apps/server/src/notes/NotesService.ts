import { NotesError, NotesState, type NoteOperation } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import { readThroughBadMoment } from "../persistence/stateFile.ts";
import { applyNoteOperation } from "./notesReducer.ts";

export class NotesService extends Context.Service<
  NotesService,
  {
    readonly mutate: (operation: NoteOperation) => Effect.Effect<void, NotesError>;
    readonly subscribe: () => Stream.Stream<NotesState, NotesError>;
  }
>()("t3/notes/NotesService") {}

const notesJson = Schema.fromJsonString(NotesState);
const decodeNotes = Schema.decodeEffect(notesJson);
const encodeNotes = Schema.encodeEffect(notesJson);

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const filePath = path.join(config.stateDir, "notes.json");
  const empty: NotesState = { version: 1, items: [] };
  const load = readThroughBadMoment(fs.readFileString(filePath)).pipe(
    Effect.flatMap((contents) => decodeNotes(contents)),
    Effect.catchIf(
      (cause) => cause._tag === "PlatformError" && cause.reason._tag === "NotFound",
      () => Effect.succeed(empty),
    ),
    Effect.catchTags({
      SchemaError: () =>
        Effect.gen(function* () {
          const existing = new Set(yield* fs.readDirectory(config.stateDir));
          const backup = `${path.basename(filePath)}.unreadable`;
          let destination = backup;
          let suffix = 0;
          while (existing.has(destination)) destination = `${backup}.${++suffix}`;
          yield* fs.rename(filePath, path.join(config.stateDir, destination));
          yield* Effect.logWarning("Invalid notes were preserved; starting empty.");
          return empty;
        }),
    }),
    Effect.mapError((cause) => new NotesError({ operation: "read", cause })),
    Effect.flatMap(SubscriptionRef.make),
  );
  // A failed read or backup must not block startup. Retry under the same lock
  // for subscribers and writers so both pick up the same list once it is readable.
  let loaded = yield* load.pipe(
    Effect.catch(() => Effect.logWarning("Could not load notes.").pipe(Effect.as(null))),
  );
  const lock = yield* Semaphore.make(1);
  const getState = Effect.gen(function* () {
    if (loaded === null) loaded = yield* load;
    return loaded;
  });

  const mutate = Effect.fn("NotesService.mutate")(function* (operation: NoteOperation) {
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* getState;
        const current = yield* SubscriptionRef.get(state);
        const saved =
          "id" in operation && operation.type !== "add"
            ? current.items.find((item) => item.id === operation.id)
            : undefined;
        const conflict = () => new NotesError({ operation: "conflict", cause: null });
        if (operation.type === "updateText" && operation.expectedText !== undefined) {
          if (
            !saved ||
            (saved.text !== operation.expectedText &&
              saved.text !== operation.pendingText &&
              saved.text !== operation.text)
          )
            return yield* conflict();
        }
        if (
          operation.type === "delete" &&
          saved &&
          operation.expectedUpdatedAt !== undefined &&
          saved.updatedAt !== operation.expectedUpdatedAt
        )
          return yield* conflict();
        if (operation.type === "clearDone" && operation.expectedDone) {
          const shown = new Map(operation.expectedDone.map(({ id, updatedAt }) => [id, updatedAt]));
          if (current.items.some((item) => item.done && shown.get(item.id) !== item.updatedAt))
            return yield* conflict();
        }
        // A confirmation must distinguish even two edits within the same millisecond.
        const time = yield* DateTime.now;
        const now = DateTime.formatIso(
          saved
            ? DateTime.makeUnsafe(
                Math.max(DateTime.toEpochMillis(time), Date.parse(saved.updatedAt) + 1),
              )
            : time,
        );
        const next = applyNoteOperation(current, operation, now);
        if (next === current) return;
        // A failed save leaves the published state unchanged. Cancellation cannot
        // interrupt the gap between committing the file and notifying clients.
        const contents = yield* encodeNotes(next).pipe(
          Effect.mapError((cause) => new NotesError({ operation: "write", cause })),
        );
        yield* writeFileStringAtomically({ filePath, contents: `${contents}\n` }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.mapError((cause) => new NotesError({ operation: "write", cause })),
          Effect.andThen(SubscriptionRef.set(state, next)),
          Effect.uninterruptible,
        );
      }),
    );
  });

  return NotesService.of({
    mutate,
    subscribe: () =>
      Stream.unwrap(lock.withPermit(getState).pipe(Effect.map(SubscriptionRef.changes))),
  });
});

export const layer = Layer.effect(NotesService, make);
