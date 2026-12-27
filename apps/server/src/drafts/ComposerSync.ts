import {
  DraftSyncError,
  SyncedDraft,
  ThreadId,
  type DraftFrame,
  composerSyncKey,
  type WriteDraft,
} from "@t3tools/contracts";
import { draftFingerprint } from "@t3tools/shared/draftFingerprint";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";

export class ComposerSync extends Context.Service<
  ComposerSync,
  {
    readonly subscribe: () => Stream.Stream<DraftFrame, DraftSyncError>;
    readonly write: (request: WriteDraft) => Effect.Effect<boolean, DraftSyncError>;
    readonly forget: (threadIds: ReadonlyArray<string>) => Effect.Effect<void, DraftSyncError>;
  }
>()("t3/drafts/ComposerSync") {}

const format = Schema.fromJsonString(Schema.Array(SyncedDraft));
const decode = Schema.decodeEffect(format);
const encode = Schema.encodeEffect(format);
type State = {
  readonly drafts: ReadonlyMap<string, SyncedDraft>;
  readonly change: SyncedDraft | null;
};

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const directory = path.join(config.stateDir, "private-drafts");
  const filePath = path.join(directory, "drafts.json");
  const lock = yield* Semaphore.make(1);
  // Lazy load. A damaged file must neither block startup nor look like a clear
  // to the other device. Keep local drafts intact and never log their contents.
  // Only a file that could be read is remembered: one failed read must not end syncing.
  const opening = yield* Semaphore.make(1);
  let opened: SubscriptionRef.SubscriptionRef<State> | undefined;
  const load = opening.withPermits(1)(
    Effect.gen(function* () {
      if (opened) return opened;
      const rows = yield* fs.readFileString(filePath).pipe(
        Effect.flatMap(decode),
        Effect.catchIf(
          (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
          () => Effect.succeed([] as const),
        ),
        Effect.mapError(() => new DraftSyncError({ message: "Could not open synced drafts." })),
      );
      opened = yield* SubscriptionRef.make<State>({
        drafts: new Map(rows.map((row) => [composerSyncKey(row.target), row] as const)),
        change: null,
      });
      return opened;
    }),
  );

  const subscribe = () =>
    Stream.unwrap(
      load.pipe(
        Effect.map((state) =>
          SubscriptionRef.changes(state).pipe(
            Stream.mapAccum(
              () => true,
              (first, value): readonly [boolean, readonly DraftFrame[]] => [
                false,
                [
                  first || !value.change
                    ? { type: "snapshot", drafts: Array.from(value.drafts.values()) }
                    : { type: "change", draft: value.change },
                ],
              ],
            ),
          ),
        ),
      ),
    );

  const write = Effect.fn("ComposerSync.write")(function* ({ target, text, base }: WriteDraft) {
    const id = composerSyncKey(target);
    const state = yield* load;
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { drafts } = yield* SubscriptionRef.get(state);
        const current = drafts.get(id)?.text ?? "";
        if (current === text) return true;
        if (draftFingerprint(current) !== base) return false;
        const next = new Map(drafts);
        const change = { target, text };
        if (text === "") next.delete(id);
        else next.set(id, change);
        const contents = yield* encode(Array.from(next.values())).pipe(
          Effect.mapError(
            () =>
              new DraftSyncError({
                message: "The drafts could not be shared with your other devices.",
              }),
          ),
        );
        if (text && (next.size > 1024 || contents.length > 2_000_000)) {
          return yield* new DraftSyncError({ message: "Synced drafts are full." });
        }
        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 }).pipe(
          Effect.andThen(writeFileStringAtomically({ filePath, contents })),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.mapError(() => new DraftSyncError({ message: "Could not save synced drafts." })),
          Effect.andThen(SubscriptionRef.set(state, { drafts: next, change })),
          Effect.uninterruptible,
        );
        return true;
      }),
    );
  });

  const forget = Effect.fn("ComposerSync.forget")(function* (threadIds: ReadonlyArray<string>) {
    if (threadIds.length === 0) return;
    const state = yield* load;
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { drafts } = yield* SubscriptionRef.get(state);
        const removed: Array<ThreadId> = [];
        for (const threadId of new Set(threadIds)) {
          const target = ThreadId.make(threadId);
          if (drafts.has(composerSyncKey(target))) removed.push(target);
        }
        if (removed.length === 0) return;
        const next = new Map(drafts);
        for (const target of removed) next.delete(composerSyncKey(target));
        const contents = yield* encode(Array.from(next.values())).pipe(
          Effect.mapError(() => new DraftSyncError({ message: "Could not save synced drafts." })),
        );
        const change: SyncedDraft | null =
          removed.length === 1 ? { target: removed[0]!, text: "" } : null;
        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 }).pipe(
          Effect.andThen(writeFileStringAtomically({ filePath, contents })),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.mapError(() => new DraftSyncError({ message: "Could not save synced drafts." })),
          Effect.andThen(SubscriptionRef.set(state, { drafts: next, change })),
          Effect.uninterruptible,
        );
      }),
    );
  });

  return ComposerSync.of({ subscribe, write, forget });
});
export const layer = Layer.effect(ComposerSync, make);
