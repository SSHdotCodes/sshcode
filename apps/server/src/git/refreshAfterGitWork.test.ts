import { assert, it } from "@effect/vitest";
import { GitManagerError } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import { refreshAfterGitWork } from "./refreshAfterGitWork.ts";

const refusal = new GitManagerError({
  operation: "runStackedAction",
  cwd: "/repo",
  detail: "The remote branch has changes.",
});

it.effect("the status is read again after Git work that was refused, stopped or done", () =>
  Effect.gen(function* () {
    const refreshed = yield* Queue.unbounded<string>();
    const never = yield* Deferred.make<never>();
    const layer = Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
      // A status that never comes back must not hold up the answer either.
      refreshStatus: (cwd) =>
        Queue.offer(refreshed, cwd).pipe(Effect.andThen(Deferred.await(never))),
    });
    yield* Effect.gen(function* () {
      const refused = yield* refreshAfterGitWork("/refused", Effect.fail(refusal)).pipe(
        Effect.flip,
      );
      assert.strictEqual(refused, refusal);
      assert.equal(yield* Queue.take(refreshed), "/refused");

      assert.equal(yield* refreshAfterGitWork("/done", Effect.succeed("pushed")), "pushed");
      assert.equal(yield* Queue.take(refreshed), "/done");

      const started = yield* Deferred.make<void>();
      const stopped = yield* refreshAfterGitWork(
        "/stopped",
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(stopped);
      assert.equal(yield* Queue.take(refreshed), "/stopped");
    }).pipe(Effect.provide(layer));
  }),
);
