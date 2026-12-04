import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";

const layerBaseDeps = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "provider-host-live-" }),
  ServerSettings.layerTest(),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({
    shouldRunScopeWork: () => Effect.succeed(true),
  }),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.succeed(HostProcess.Environment, {}),
  NodeCrypto.layer,
).pipe(Layer.provideMerge(NodeServices.layer));

describe("ProviderHostLive", () => {
  it.effect("gates initial provider probes behind ServerActivation until the server is ready", () =>
    Effect.gen(function* () {
      const activation = yield* Deferred.make<void>();
      const host = yield* ProviderHost.ProviderHost.pipe(
        Effect.provide(
          ProviderHostLive.layer.pipe(
            Layer.provide(layerBaseDeps),
            Layer.provide(Layer.succeed(ServerActivation, Deferred.await(activation))),
          ),
        ),
      );
      assert.isDefined(host.initialProbeReady);
      const released = yield* Deferred.make<void>();
      const probe = yield* host.initialProbeReady!.pipe(
        Effect.andThen(Deferred.succeed(released, undefined)),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      assert.isFalse(yield* Deferred.isDone(released));
      yield* Deferred.succeed(activation, undefined);
      yield* Fiber.join(probe);
      assert.isTrue(yield* Deferred.isDone(released));
    }).pipe(Effect.scoped),
  );

  it.effect("leaves initialProbeReady unset when ServerActivation is absent", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost.pipe(
        Effect.provide(ProviderHostLive.layer.pipe(Layer.provide(layerBaseDeps))),
      );
      assert.isUndefined(host.initialProbeReady);
    }),
  );
});
