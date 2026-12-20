import {
  HarnessDefaultsError,
  HarnessDefaultsState,
  type HarnessDefaultsPatch,
  type PersonalEffort,
  EFFORT_MODEL_ID,
  EFFORT_LEVEL,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Equal from "effect/Equal";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import { patchHarnessDefaults, mergeModelEfforts } from "@t3tools/shared/harnessDefaults";

export class HarnessDefaultsService extends Context.Service<
  HarnessDefaultsService,
  {
    readonly update: (operation: HarnessDefaultsPatch) => Effect.Effect<void, HarnessDefaultsError>;
    /** Personal choices come from authenticated picker actions or the paired host.
     * They are not part of the public settings patch. */
    readonly rememberEfforts?: (
      choices: Readonly<Record<string, PersonalEffort>>,
      source?: "paired",
    ) => Effect.Effect<void, HarnessDefaultsError>;
    readonly get: Effect.Effect<HarnessDefaultsState>;
    readonly subscribe: () => Stream.Stream<HarnessDefaultsState>;
  }
>()("t3/harnessDefaults/HarnessDefaultsService") {}

const defaultsJson = Schema.fromJsonString(HarnessDefaultsState);
const decodeDefaults = Schema.decodeEffect(defaultsJson);
const encodeDefaults = Schema.encodeEffect(defaultsJson);

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const filePath = path.join(config.stateDir, "harness-defaults.json");
  // Defaults must never keep the server from starting: an unreadable file is set
  // aside (so nothing is lost) and defaults start empty.
  const empty: HarnessDefaultsState = { harnesses: {} };
  const initial = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap((contents) => decodeDefaults(contents)),
    Effect.catchIf(
      (cause) => cause._tag === "PlatformError" && cause.reason._tag === "NotFound",
      () => Effect.succeed(empty),
    ),
    Effect.catch((cause) =>
      Effect.logWarning("Could not read harness defaults; using harness config.", { cause }).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const existing = new Set(yield* fs.readDirectory(config.stateDir));
            const backup = `${path.basename(filePath)}.unreadable`;
            let destination = backup;
            let suffix = 0;
            while (existing.has(destination)) destination = `${backup}.${++suffix}`;
            yield* fs.rename(filePath, path.join(config.stateDir, destination));
          }).pipe(Effect.ignore),
        ),
        Effect.as(empty),
      ),
    ),
  );
  const state = yield* SubscriptionRef.make<HarnessDefaultsState>(initial);
  const lock = yield* Semaphore.make(1);
  let fileState = initial;
  let paired = empty;
  const publish = (local: HarnessDefaultsState) =>
    Effect.gen(function* () {
      const effective = mergeModelEfforts(
        local,
        paired.modelEfforts,
        yield* Clock.currentTimeMillis,
      );
      fileState = local;
      yield* SubscriptionRef.set(state, effective);
    });
  // The file as last read or written. Another writer (a copy from another computer) can change it under
  // a running server; an update starts from that file, never writes the older state over it.
  const version = fs.stat(filePath).pipe(
    Effect.map(
      (info) =>
        `${Option.getOrUndefined(info.ino)}:${Option.getOrUndefined(info.mtime)?.getTime()}:${info.size}`,
    ),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
    Effect.orElseSucceed(() => undefined),
  );
  let seen = yield* version;
  const save = (next: HarnessDefaultsState) =>
    Effect.gen(function* () {
      // A failed save leaves the published state unchanged. Cancellation cannot
      // interrupt the gap between committing the file and notifying clients.
      const contents = yield* encodeDefaults(next).pipe(
        Effect.mapError((cause) => new HarnessDefaultsError({ operation: "write", cause })),
      );
      yield* writeFileStringAtomically({ filePath, contents: `${contents}\n` }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) => new HarnessDefaultsError({ operation: "write", cause })),
        Effect.andThen(publish(next)),
        Effect.andThen(
          version.pipe(
            Effect.map((current) => {
              seen = current;
            }),
          ),
        ),
        Effect.uninterruptible,
      );
    });
  const reload = Effect.gen(function* () {
    const current = yield* version;
    if (current === undefined) return false;
    if (current === seen) return true;
    if (current === null) {
      yield* publish(empty);
      seen = current;
      return true;
    }
    const stored = yield* fs.readFileString(filePath).pipe(
      Effect.flatMap((contents) => decodeDefaults(contents)),
      Effect.option,
    );
    if (Option.isNone(stored)) return false;
    // A copy can arrive between a local picker edit and the next poll.
    // A newer level or reset survives even if the other machine is stale.
    const merged = mergeModelEfforts(
      stored.value,
      fileState.modelEfforts,
      yield* Clock.currentTimeMillis,
    );
    if (merged !== stored.value) {
      if ((yield* version) !== current) return false;
      return yield* save(merged).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    }
    yield* publish(stored.value);
    seen = current;
    return true;
  });

  const modify = Effect.fn("HarnessDefaultsService.modify")(function* (
    apply: (current: HarnessDefaultsState) => HarnessDefaultsState,
  ) {
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* reload))
          return yield* new HarnessDefaultsError({
            operation: "write",
            cause: "Unreadable harness defaults",
          });
        const next = apply(fileState);
        if (Equal.equals(next, fileState)) return;
        yield* save(next);
      }),
    );
  });

  // The Mac replaces the remote host's copy atomically. Watch the directory for open pickers,
  // and recheck on read in case a turn races the notification.
  const onRemote = (yield* HostProcess.Environment).T3CODE_REMOTE_MACHINE;
  // Every provider list read on a remote host comes through here. Readers join a check that has not
  // started yet, so each still sees a copy finished before it asked, and a slow disk costs at
  // most two checks rather than one queued per reader. The check runs on its own fiber, so a
  // reader that disconnects mid-check cannot strand the others; it ends after one stat.
  let nextCheck: Deferred.Deferred<boolean> | undefined;
  const refresh = Effect.suspend(() => {
    if (nextCheck !== undefined) return Deferred.await(nextCheck);
    const check = Deferred.makeUnsafe<boolean>();
    nextCheck = check;
    return lock
      .withPermit(
        Effect.suspend(() => {
          if (nextCheck === check) nextCheck = undefined;
          return reload;
        }),
      )
      .pipe(
        Effect.withSpan("HarnessDefaultsService.check"),
        Effect.exit,
        Effect.flatMap((exit) => Deferred.done(check, exit)),
        Effect.forkDetach,
        Effect.andThen(Deferred.await(check)),
      );
  });
  if (onRemote) {
    yield* fs.watch(config.stateDir).pipe(
      Stream.filter((event) => path.resolve(config.stateDir, event.path) === filePath),
      Stream.runForEach(() => refresh),
      Effect.ignore,
      Effect.forkScoped,
    );
  }
  return HarnessDefaultsService.of({
    update: (operation) => modify((current) => patchHarnessDefaults(current, operation)),
    rememberEfforts: (choices, source) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (
          Object.entries(choices).some(
            ([model, choice]) =>
              !EFFORT_MODEL_ID.test(model) ||
              (choice.value !== null && !EFFORT_LEVEL.test(choice.value)) ||
              !Number.isSafeInteger(choice.pickedAt) ||
              choice.pickedAt <= 0,
          )
        )
          return yield* new HarnessDefaultsError({
            operation: "decode",
            cause: "Invalid effort choice",
          });
        if (source === "paired") {
          return yield* lock.withPermit(
            Effect.gen(function* () {
              const next = mergeModelEfforts(paired, choices, now);
              if (next === paired) return;
              paired = next;
              yield* publish(fileState);
            }).pipe(Effect.uninterruptible),
          );
        }
        yield* modify((current) =>
          mergeModelEfforts(
            current,
            Object.fromEntries(
              Object.entries(choices).filter(
                ([key, choice]) => choice.pickedAt > (paired.modelEfforts?.[key]?.pickedAt ?? 0),
              ),
            ),
            now,
          ),
        );
      }),
    get: onRemote
      ? refresh.pipe(Effect.andThen(SubscriptionRef.get(state)))
      : SubscriptionRef.get(state),
    subscribe: () => SubscriptionRef.changes(state),
  });
});

export const layer = Layer.effect(HarnessDefaultsService, make);
