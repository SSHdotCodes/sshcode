import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { timingSafeEqualText } from "../auth/utils.ts";

const LIFETIME_NS = 10_000_000_000n;
const MAX_CHALLENGES = 16;
const CHALLENGE_ID = /^[a-f0-9]{32}$/;

// This directory belongs to one runtime, even when its socket uses the shared fallback directory.
export const makeChallenges = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Crypto.Crypto;
  const clock = yield* Clock.Clock;
  const scope = yield* Effect.scope;
  const mutex = yield* Semaphore.make(1);
  const entries = new Map<
    string,
    {
      readonly expiresAt: bigint;
      proof: string | undefined;
      readonly removed: Deferred.Deferred<void>;
    }
  >();
  const filePath = (id: string) => path.join(directory, id);
  const unlink = (id: string) => fs.remove(filePath(id), { force: true });

  // Only touch filenames this protocol creates. In particular, never recursively remove anything.
  yield* Effect.forEach(
    (yield* fs.readDirectory(directory)).filter((name) => CHALLENGE_ID.test(name)),
    unlink,
    { discard: true },
  );

  yield* Effect.addFinalizer(() =>
    Effect.forEach(entries.keys(), (id) => unlink(id).pipe(Effect.ignore), { discard: true }),
  );

  const remove = (id: string) =>
    Effect.gen(function* () {
      const entry = entries.get(id);
      if (entry === undefined) return;
      entry.proof = undefined;
      yield* unlink(id);
      entries.delete(id);
      yield* Deferred.succeed(entry.removed, undefined);
    });

  const issue = mutex.withPermits(1)(
    Effect.gen(function* () {
      if (entries.size === MAX_CHALLENGES) {
        const oldest = entries.keys().next();
        if (!oldest.done) yield* remove(oldest.value);
      }

      const id = Buffer.from(yield* crypto.randomBytes(16)).toString("hex");
      const bytes = yield* crypto.randomBytes(32);
      const removed = yield* Deferred.make<void>();
      const expiresAt = (yield* clock.monotonicTimeNanos) + LIFETIME_NS;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(filePath(id), { flag: "wx", mode: 0o600, noFollow: true });
          yield* file.writeAll(bytes).pipe(Effect.onError(() => unlink(id).pipe(Effect.ignore)));
        }),
      );
      entries.set(id, { expiresAt, proof: Buffer.from(bytes).toString("base64url"), removed });

      const expire = Effect.gen(function* () {
        const now = yield* clock.monotonicTimeNanos;
        if (now < expiresAt) yield* clock.sleep(Duration.nanos(expiresAt - now));
        yield* mutex.withPermits(1)(remove(id).pipe(Effect.uninterruptible));
      });
      yield* Effect.raceFirst(expire, Deferred.await(removed)).pipe(
        Effect.ignore,
        Effect.forkIn(scope, { uninterruptible: false }),
      );
      return id;
    }).pipe(Effect.uninterruptible),
  );

  const consume = (authorization: string | undefined) =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        const match = /^T3-Control ([a-f0-9]{32})\.(.*)$/.exec(authorization ?? "");
        if (match === null) return false;
        const [, id, presented] = match;
        if (id === undefined || presented === undefined) return false;
        const entry = entries.get(id);
        if (entry === undefined) return false;
        const proof = entry.proof;
        const now = yield* clock.monotonicTimeNanos;
        const valid = proof !== undefined && timingSafeEqualText(proof, presented);
        yield* remove(id);
        return valid && now < entry.expiresAt;
      }).pipe(Effect.uninterruptible),
    );

  return { issue, consume };
});
