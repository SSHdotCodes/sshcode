import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { makeProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";

it.effect("an account that could not be set up is there again once its cause is gone", () =>
  Effect.gen(function* () {
    const driverKind = ProviderDriverKind.make("test");
    const instanceId = ProviderInstanceId.make("second");
    let diskFull = true;
    let attempts = 0;
    const driver: ProviderDriver<object> = {
      driverKind,
      metadata: { displayName: "Test" },
      configSchema: Schema.Struct({}),
      defaultConfig: () => ({}),
      create: () =>
        Effect.suspend(() => {
          attempts++;
          return diskFull
            ? Effect.fail(
                new ProviderDriverError({
                  driver: driverKind,
                  instanceId,
                  detail: "No space left on device.",
                }),
              )
            : Effect.succeed({
                instanceId,
                driverKind,
                orchestrationAdapter: {},
                snapshot: { streamChanges: Stream.empty },
              } as unknown as ProviderInstance);
        }),
    };
    const { registry } = yield* makeProviderInstanceRegistry({
      drivers: [driver],
      configMap: { [instanceId]: { driver: driverKind } },
    });
    const [shown] = yield* registry.listUnavailable;
    expect(shown?.unavailableReason).toContain("No space left on device.");

    const changes = yield* registry.subscribeChanges;
    yield* TestClock.adjust("1 minute");
    expect(attempts).toBe(2);
    expect(yield* registry.listUnavailable).toEqual([shown]);
    expect(yield* PubSub.takeUpTo(changes, 10)).toEqual([]);

    diskFull = false;
    yield* TestClock.adjust("1 minute");
    expect((yield* registry.getInstance(instanceId))?.instanceId).toBe(instanceId);
    expect(yield* registry.listUnavailable).toEqual([]);
    expect(yield* PubSub.takeUpTo(changes, 10)).toHaveLength(1);
    yield* TestClock.adjust("10 minutes");
    expect(attempts).toBe(3);
  }).pipe(Effect.provide(NodeCrypto.layer), Effect.scoped),
);
