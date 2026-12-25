import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import { describe, expect, it } from "@effect/vitest";
import { refreshPickerCatalogs } from "./refreshPickerCatalogs.ts";

describe("model picker discovery", () => {
  it.live(
    "publishes a fast catalog while another is blocked and shares the pass across devices",
    () => {
      return Effect.gen(function* () {
        const slow = ProviderInstanceId.make("slow"),
          fast = ProviderInstanceId.make("fast");
        const gate = yield* Deferred.make<void>();
        const published = yield* Deferred.make<void>();
        let probes = 0,
          manifests = 0,
          discoveries = 0;
        const accounts = [
          { instanceId: slow, enabled: true },
          {
            instanceId: fast,
            enabled: true,
            refreshModels: () =>
              Effect.sync(() => {
                discoveries++;
              }),
          },
          { instanceId: ProviderInstanceId.make("off"), enabled: false },
        ];
        const registry = {
          refreshInstance: (id: ProviderInstanceId) =>
            Effect.gen(function* () {
              probes++;
              if (id === slow) yield* Deferred.await(gate);
              if (id === fast && discoveries === 1) yield* Deferred.succeed(published, undefined);
              return [{ instanceId: id, enabled: true, installed: true }];
            }),
        };
        const run = refreshPickerCatalogs(
          registry,
          {
            listInstances: Effect.succeed(accounts),
            getInstance: (id) => Effect.succeed(accounts.find((a) => a.instanceId === id)),
          },
          Effect.sync(() => manifests++),
        );
        const first = yield* run.pipe(Effect.forkChild);
        yield* Deferred.await(published);
        const second = yield* run.pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(first);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(second);
        expect([manifests, probes, discoveries]).toEqual([1, 3, 1]);
        yield* run;
        expect([manifests, probes, discoveries]).toEqual([2, 6, 2]);
      }).pipe(Effect.timeout("30 seconds"));
    },
  );

  it.live("never opens a discovery session after an account is replaced", () => {
    const instanceId = ProviderInstanceId.make("swapped");
    let current = true;
    const account = { instanceId, enabled: true, refreshModels: () => Effect.die("stale account") };
    return refreshPickerCatalogs(
      {
        refreshInstance: () =>
          Effect.sync(() => {
            current = false;
            return [{ instanceId, enabled: true, installed: true }];
          }),
      },
      {
        listInstances: Effect.succeed([account]),
        getInstance: () => Effect.sync(() => (current ? account : { ...account })),
      },
      Effect.void,
    );
  });
});
