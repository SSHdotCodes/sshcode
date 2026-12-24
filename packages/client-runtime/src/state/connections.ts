import type { EnvironmentId as EnvironmentIdType } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom } from "effect/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Introductions from "../connection/introductions.ts";
import { E2eClient } from "../e2e/client.ts";
import {
  GitHubRoutingPermissions,
  type GitHubRoutingPermission,
  type StoredGitHubRoutingPermission,
} from "../connection/githubRoutingPermissions.ts";
import {
  createAtomCommandScheduler,
  createRuntimeCommand,
  followStreamInEnvironment,
} from "./runtime.ts";

export interface EnvironmentCatalogState {
  readonly isReady: boolean;
  readonly entries: ReadonlyMap<EnvironmentIdType, ConnectionCatalogEntry>;
}

/**
 * Environments that take part in the workspace: projects, threads, and shell
 * summaries only come from these. Disabled environments stay in `entries` so
 * Settings can list them and switch them back on.
 */
export function* enabledEnvironmentIds(
  catalog: EnvironmentCatalogState,
): Generator<EnvironmentIdType> {
  for (const [environmentId, entry] of catalog.entries) {
    if (entry.enabled && entry.unsupportedReason === undefined) {
      yield environmentId;
    }
  }
}

const EMPTY_INTRODUCTIONS: Introductions.IntroductionsState = Object.freeze({
  introduced: new Set<EnvironmentIdType>(),
  conflicts: [],
});

const EMPTY_ENVIRONMENT_CATALOG_STATE: EnvironmentCatalogState = Object.freeze({
  isReady: false,
  entries: new Map(),
});

export function createEnvironmentCatalogAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const serial = { mode: "serial" as const, key: () => "environment-catalog" };
  const catalogAtom = runtime.atom(
    Stream.unwrap(
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.map((registry) =>
          SubscriptionRef.changes(registry.entries).pipe(
            Stream.map((entries) => ({
              isReady: true,
              entries,
            })),
          ),
        ),
      ),
    ),
    { initialValue: EMPTY_ENVIRONMENT_CATALOG_STATE },
  );

  const catalogValueAtom = Atom.make((get) =>
    Option.getOrElse(AsyncResult.value(get(catalogAtom)), () => EMPTY_ENVIRONMENT_CATALOG_STATE),
  ).pipe(Atom.withLabel("environment-catalog-value"));

  const githubRoutingPermissionsAtom = runtime.atom(
    Stream.unwrap(GitHubRoutingPermissions.pipe(Effect.map((permissions) => permissions.changes))),
    { initialValue: [] as ReadonlyArray<StoredGitHubRoutingPermission> },
  );
  const githubRoutingPermissionsValueAtom = Atom.make((get) =>
    Option.getOrElse(AsyncResult.value(get(githubRoutingPermissionsAtom)), () => []),
  ).pipe(Atom.withLabel("environment-github-routing-permissions"));
  const setGitHubRoutingPermission = createRuntimeCommand(runtime, {
    label: "environment-catalog:github-routing-permission",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: Effect.fn(function* (input: {
      readonly environmentId: EnvironmentIdType;
      readonly permission: GitHubRoutingPermission;
    }) {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const entry = (yield* SubscriptionRef.get(registry.entries)).get(input.environmentId);
      if (entry === undefined)
        return yield* new EnvironmentRegistry.EnvironmentNotRegisteredError({
          environmentId: input.environmentId,
        });
      const permissions = yield* GitHubRoutingPermissions;
      yield* permissions.set(entry, input.permission);
    }),
  });

  const networkStatusAtom = runtime.atom(
    Stream.unwrap(
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.map((registry) => SubscriptionRef.changes(registry.networkStatus)),
      ),
    ),
    { initialValue: "unknown" as const },
  );

  const networkStatusValueAtom = Atom.make((get) =>
    Option.getOrElse(AsyncResult.value(get(networkStatusAtom)), () => "unknown" as const),
  ).pipe(Atom.withLabel("environment-network-status-value"));

  const stateAtom = Atom.family((environmentId: EnvironmentIdType) =>
    runtime.atom(
      followStreamInEnvironment(
        environmentId,
        Stream.unwrap(
          EnvironmentSupervisor.EnvironmentSupervisor.pipe(
            Effect.map((supervisor) => SubscriptionRef.changes(supervisor.state)),
          ),
        ),
      ),
      { initialValue: AVAILABLE_CONNECTION_STATE },
    ),
  );

  const introductionsAtom = runtime.atom(
    Stream.unwrap(
      Effect.serviceOption(Introductions.Introductions).pipe(
        Effect.map((service) =>
          Option.isSome(service) ? SubscriptionRef.changes(service.value.state) : Stream.empty,
        ),
      ),
    ),
    { initialValue: EMPTY_INTRODUCTIONS },
  );
  /** What trusted servers introduced, and conflicts to show once each. */
  const introductionsValueAtom = Atom.make((get) =>
    Option.getOrElse(AsyncResult.value(get(introductionsAtom)), () => EMPTY_INTRODUCTIONS),
  ).pipe(Atom.withLabel("environment-introductions-value"));
  /**
   * Whether a computer T3 Connect lists needs confirming before this device may add it
   * (rule K, `connection/introductions.ts`). Follows saved computers and introductions.
   */
  const relayAdditionNeedsConfirmingResultAtom = Atom.family((environmentId: EnvironmentIdType) =>
    runtime
      .atom(
        Stream.unwrap(
          Effect.gen(function* () {
            const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
            const introductions = yield* Effect.serviceOption(Introductions.Introductions);
            const e2e = yield* Effect.serviceOption(E2eClient);
            return Stream.mergeAll(
              [
                SubscriptionRef.changes(registry.entries).pipe(Stream.map(() => undefined)),
                SubscriptionRef.changes(registry.platformSettled).pipe(Stream.map(() => undefined)),
                Option.isSome(introductions)
                  ? SubscriptionRef.changes(introductions.value.state).pipe(
                      Stream.map(() => undefined),
                    )
                  : Stream.empty,
              ],
              { concurrency: "unbounded" },
            ).pipe(
              Stream.mapEffect(() =>
                Effect.gen(function* () {
                  return yield* Introductions.needsConfirming(
                    e2e,
                    yield* SubscriptionRef.get(registry.entries),
                    environmentId,
                    yield* SubscriptionRef.get(registry.platformSettled),
                  );
                }),
              ),
              Stream.changes,
            );
          }),
        ),
        { initialValue: false },
      )
      .pipe(Atom.withLabel(`environment-relay-addition:${environmentId}`)),
  );
  const relayAdditionNeedsConfirmingAtom = Atom.family((environmentId: EnvironmentIdType) =>
    Atom.make((get) =>
      Option.getOrElse(
        AsyncResult.value(get(relayAdditionNeedsConfirmingResultAtom(environmentId))),
        () => false,
      ),
    ).pipe(Atom.withLabel(`environment-relay-addition-value:${environmentId}`)),
  );
  const dismissIntroductionConflict = createRuntimeCommand(runtime, {
    label: "environment-catalog:dismiss-introduction-conflict",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (environmentId: EnvironmentIdType) =>
      Effect.serviceOption(Introductions.Introductions).pipe(
        Effect.flatMap((service) =>
          Option.isSome(service) ? service.value.dismissConflict(environmentId) : Effect.void,
        ),
      ),
  });

  const register = createRuntimeCommand(runtime, {
    label: "environment-catalog:register",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (
      target: Parameters<EnvironmentRegistry.EnvironmentRegistry["Service"]["register"]>[0],
    ) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.register(target)),
      ),
  });
  /** Removals the app makes on its own; they keep the computer's E2E pin. */
  const remove = createRuntimeCommand(runtime, {
    label: "environment-catalog:remove",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (environmentId: EnvironmentIdType) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.remove(environmentId)),
      ),
  });
  /** The user's own Remove: also forgets the computer's E2E pin, so a reset one can pair again. */
  const removeByUser = createRuntimeCommand(runtime, {
    label: "environment-catalog:remove-by-user",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (environmentId: EnvironmentIdType) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.remove(environmentId, { forgetPin: true })),
      ),
  });
  const removeRelayEnvironments = createRuntimeCommand(runtime, {
    label: "environment-catalog:remove-relay-environments",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (_input: void) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.removeRelayEnvironments()),
      ),
  });
  const setEnabled = createRuntimeCommand(runtime, {
    label: "environment-catalog:set-enabled",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (input: { readonly environmentId: EnvironmentIdType; readonly enabled: boolean }) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.setEnabled(input.environmentId, input.enabled)),
      ),
  });
  /**
   * Opens or drops an enabled environment's socket without switching it off or
   * persisting anything. Its threads and cache stay listed while it rests.
   */
  const setAwake = createRuntimeCommand(runtime, {
    label: "environment-catalog:set-awake",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (input: { readonly environmentId: EnvironmentIdType; readonly awake: boolean }) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) =>
          registry.run(
            input.environmentId,
            EnvironmentSupervisor.EnvironmentSupervisor.pipe(
              Effect.flatMap((supervisor) =>
                input.awake ? supervisor.connect : supervisor.disconnect,
              ),
            ),
          ),
        ),
      ),
  });
  const removeRoute = createRuntimeCommand(runtime, {
    label: "environment-catalog:remove-route",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (input: { readonly environmentId: EnvironmentIdType; readonly routeId: string }) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.removeRoute(input.environmentId, input.routeId)),
      ),
  });
  const reorderRoutes = createRuntimeCommand(runtime, {
    label: "environment-catalog:reorder-routes",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (input: {
      readonly environmentId: EnvironmentIdType;
      readonly routeIds: ReadonlyArray<string>;
    }) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.reorderRoutes(input.environmentId, input.routeIds)),
      ),
  });
  const retryNow = createRuntimeCommand(runtime, {
    label: "environment-catalog:retry-now",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (environmentId: EnvironmentIdType) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.retryNow(environmentId)),
      ),
  });
  const connectWithoutEncryption = createRuntimeCommand(runtime, {
    label: "environment-catalog:connect-without-encryption",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (environmentId: EnvironmentIdType) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.connectWithoutEncryption(environmentId)),
      ),
  });
  const stopConnectingWithoutEncryption = createRuntimeCommand(runtime, {
    label: "environment-catalog:stop-connecting-without-encryption",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (environmentId: EnvironmentIdType) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.stopConnectingWithoutEncryption(environmentId)),
      ),
  });

  return {
    catalogAtom,
    catalogValueAtom,
    githubRoutingPermissionsValueAtom,
    setGitHubRoutingPermission,
    networkStatusAtom,
    networkStatusValueAtom,
    stateAtom,
    introductionsValueAtom,
    relayAdditionNeedsConfirmingAtom,
    dismissIntroductionConflict,
    register,
    remove,
    removeByUser,
    removeRoute,
    reorderRoutes,
    removeRelayEnvironments,
    retryNow,
    connectWithoutEncryption,
    stopConnectingWithoutEncryption,
    setAwake,
    setEnabled,
  };
}
