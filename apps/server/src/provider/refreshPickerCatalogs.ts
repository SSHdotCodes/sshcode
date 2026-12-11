import {
  type ProviderInstanceId,
  ProviderSetupError,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

type Source = Pick<
  ProviderInstance,
  "enabled" | "instanceId" | "invalidateCaches" | "refreshModels"
>;
type Sources = {
  readonly listInstances: Effect.Effect<readonly Source[]>;
  readonly getInstance: (id: ProviderInstanceId) => Effect.Effect<Source | undefined>;
};
type Registry = {
  readonly refreshInstance: (
    id: ProviderInstanceId,
  ) => Effect.Effect<ReadonlyArray<Pick<ServerProvider, "instanceId" | "installed" | "enabled">>>;
};

const pending = new WeakMap<Registry, Deferred.Deferred<void, ProviderSetupError>>();

/** Picker clients already subscribe to config changes. Each provider can publish as
 * soon as it's ready, including drivers that need a separate discovery session.
 * Coalesce overlapping phone and desktop requests, even if one disconnects. */
export const refreshPickerCatalogs = Effect.fn("refreshPickerCatalogs")(function* (
  registry: Registry,
  sources: Sources,
  refreshManifest: Effect.Effect<unknown>,
) {
  const completion = yield* Effect.uninterruptible(
    Effect.gen(function* () {
      const active = pending.get(registry);
      if (active) return active;
      const done = Deferred.makeUnsafe<void, ProviderSetupError>();
      pending.set(registry, done);
      yield* Effect.gen(function* () {
        yield* refreshManifest;
        const instances = yield* sources.listInstances;
        const errors = yield* Effect.forEach(
          instances,
          (instance) =>
            Effect.gen(function* () {
              const id = instance.instanceId;
              if (!instance.enabled || (yield* sources.getInstance(id)) !== instance) return;
              yield* instance.invalidateCaches ?? Effect.void;
              const providers = yield* registry.refreshInstance(id);
              if (
                !instance.refreshModels ||
                !providers.some((p) => p.instanceId === id && p.enabled && p.installed) ||
                (yield* sources.getInstance(id)) !== instance
              )
                return;
              const result = yield* instance.refreshModels().pipe(Effect.result);
              if (result._tag === "Failure")
                return new ProviderSetupError({
                  instanceId: id,
                  operation: "refresh-models",
                  detail: result.failure.detail,
                });
              if ((yield* sources.getInstance(id)) === instance)
                yield* registry.refreshInstance(id);
            }),
          { concurrency: "unbounded" },
        );
        // A failed discovery must not cancel other accounts' pending publications.
        const error = errors.find((value) => value !== undefined);
        if (error) return yield* error;
      }).pipe(
        Effect.interruptible,
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            pending.delete(registry);
            yield* Deferred.done(done, exit);
          }),
        ),
        Effect.forkDetach,
      );
      return done;
    }),
  );
  yield* Deferred.await(completion);
});
