import type { RelayEnvironmentStatusResponse } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";

import * as ConnectionResolver from "./resolver.ts";
import * as ConnectionDriver from "./driver.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as ConnectionOnboarding from "./onboarding.ts";
import * as Introductions from "./introductions.ts";
import { connectionRoutes, hasRelayRoute } from "./routes.ts";
import {
  ConnectionTimings,
  type ConnectionTimingsShape,
  DEFAULT_CONNECTION_TIMINGS,
} from "./timings.ts";
import * as PlatformConnectionSource from "../platform/source.ts";
import * as RelayEnvironmentDiscovery from "../relay/discovery.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import { layerRecentEnvironmentDescriptors } from "../environment/descriptor.ts";
import * as RpcSession from "../rpc/session.ts";
import { E2eClient } from "../e2e/client.ts";

export const watchDiscoveredCompatibility = Effect.fn("connection.watchDiscoveredCompatibility")(
  function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
    const e2e = yield* Effect.serviceOption(E2eClient);
    // A pinned environment's compatibility comes only from its authenticated handshake; the
    // relay's status is unauthenticated, so it never blocks or unblocks one (M6). A store that
    // can't be read counts as pinned.
    const pinned = (environmentId: string) =>
      Option.isNone(e2e)
        ? Effect.succeed(false)
        : Effect.tryPromise(() => e2e.value.platform.trust.readPin(environmentId)).pipe(
            Effect.map((pin) => pin !== undefined),
            Effect.orElseSucceed(() => true),
          );
    const seenChecks = new Map<string, RelayEnvironmentStatusResponse>();
    yield* Stream.merge(
      SubscriptionRef.changes(discovery.state),
      SubscriptionRef.changes(registry.entries),
    ).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(discovery.state);
          if (!current.refreshing) {
            for (const environmentId of seenChecks.keys()) {
              if (!current.environments.has(environmentId)) seenChecks.delete(environmentId);
            }
          }
          const registered = yield* SubscriptionRef.get(registry.entries);
          for (const entry of current.environments.values()) {
            const status = Option.getOrNull(entry.status);
            const descriptor = status?.descriptor;
            if (status === null || descriptor === undefined) continue;
            const environmentId = entry.environment.environmentId;
            // Discovery describes the server behind the relay route. A direct
            // connection (the desktop's own server, a saved URL, SSH) can reach
            // a different server with the same environment id, such as a
            // preview app that shares the home directory. Its socket handshake
            // already checks the protocol.
            const saved = registered.get(environmentId);
            if (
              saved === undefined ||
              connectionRoutes(saved).length !== 1 ||
              !hasRelayRoute(saved)
            )
              continue;
            if (yield* pinned(environmentId)) continue;
            const previous = seenChecks.get(environmentId);
            const fresh =
              previous?.checkedAt !== status.checkedAt ||
              (previous.descriptor?.orchestrationProtocolVersion ?? 1) !==
                (descriptor.orchestrationProtocolVersion ?? 1) ||
              previous.descriptor?.serverVersion !== descriptor.serverVersion;
            const error = orchestrationProtocolCompatibilityError(descriptor);
            // A replayed health result must not clear a newer socket rejection.
            if (error !== null || fresh) yield* registry.setCompatibility(environmentId, error);
            seenChecks.set(environmentId, status);
          }
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not apply discovered environment compatibility.", { error }),
          ),
        ),
      ),
    );
  },
);

export interface ConnectionLayerOptions extends RpcSession.RpcSessionOptions {
  /** Defaults to {@link DEFAULT_CONNECTION_TIMINGS}, which suit a desktop. */
  readonly timings?: ConnectionTimingsShape;
}

export function layerWithOptions(options: ConnectionLayerOptions) {
  // The resolver reads discovery's relay list for pinned T3 Connect routes. Layers memoize by
  // reference, so the driver and the services below share one resolver and one discovery.
  const layerResolver = ConnectionResolver.layer.pipe(
    Layer.provide(RelayEnvironmentDiscovery.layer),
  );
  const layerDriver = ConnectionDriver.layer.pipe(
    Layer.provide(Layer.mergeAll(layerResolver, RpcSession.layer(options))),
  );
  const layerRegistry = EnvironmentRegistry.layer.pipe(Layer.provide(layerDriver));
  const layerOnboarding = ConnectionOnboarding.layer.pipe(Layer.provide(layerRegistry));
  const layerConnectionServices = Layer.mergeAll(
    layerRegistry,
    RelayEnvironmentDiscovery.layer,
    layerOnboarding,
    // Exposed for updating hosts too old to connect through the driver.
    layerResolver,
  );
  const layerConnectionStartup = Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      yield* watchDiscoveredCompatibility().pipe(Effect.forkScoped);
      // Required here so every app provides it; the registry follows it from `start`.
      yield* PlatformConnectionSource.PlatformConnectionSource;
      yield* registry.start;
    }).pipe(Effect.withSpan("clientRuntime.connection.application.start")),
  );
  return layerConnectionStartup.pipe(
    Layer.provideMerge(layerConnectionServices),
    // Before the registry, which reads it as it builds.
    Layer.provideMerge(Introductions.layer),
    Layer.provideMerge(RemoteEnvironmentAuthorization.layer),
    // One cache, so the route check's descriptor serves the steps after it.
    Layer.provideMerge(layerRecentEnvironmentDescriptors),
    Layer.provide(Layer.succeed(ConnectionTimings, options.timings ?? DEFAULT_CONNECTION_TIMINGS)),
  );
}

export const layer = layerWithOptions({});
