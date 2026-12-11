/**
 * The source control drivers this build ships with, loaded on first use. Both registries,
 * repository operations and pull requests, read through `SourceControlDrivers`; a host with
 * no driver here shows up as unsupported.
 *
 * Adding a host means writing its `@t3tools/source-control-<host>` package and registering
 * its lazy loader in `DRIVERS` below.
 *
 * @module sourceControl/builtInDrivers
 */
import { SourceControlProviderKind } from "@t3tools/contracts";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import type { HttpClient } from "effect/http";

import * as ServerSourceControlHost from "./ServerSourceControlHost.ts";

/** Every host's driver, built on first use. Everything that reads a host reads it here. */
export class SourceControlDrivers extends Context.Service<
  SourceControlDrivers,
  {
    /** Ordered as the hosts appear in discovery. */
    readonly kinds: ReadonlyArray<SourceControlProviderKind>;
    /** Null for a kind this server has no driver for. */
    readonly get: (
      kind: SourceControlProviderKind,
    ) => Effect.Effect<SourceControlDriverInstance | null>;
    /** The instances built so far, in `kinds` order. */
    readonly loaded: () => ReadonlyArray<SourceControlDriverInstance>;
  }
>()("t3/sourceControl/builtInDrivers/SourceControlDrivers") {}

/** @public */
export function fromInstances(
  instances: ReadonlyArray<SourceControlDriverInstance>,
): SourceControlDrivers["Service"] {
  const byKind = new Map(instances.map((instance) => [instance.sourceControl.kind, instance]));
  return {
    kinds: [...byKind.keys()],
    get: (kind) => Effect.succeed(byKind.get(kind) ?? null),
    loaded: () => instances,
  };
}

/** Ordered as the hosts appear in discovery. */
export const BUILT_IN_SOURCE_CONTROL_KINDS: ReadonlyArray<SourceControlProviderKind> = [
  SourceControlProviderKind.make("github"),
  SourceControlProviderKind.make("gitlab"),
  SourceControlProviderKind.make("azure-devops"),
  SourceControlProviderKind.make("bitbucket"),
  SourceControlProviderKind.make("forgejo"),
  SourceControlProviderKind.make("gitcafe"),
];

type DriverHostServices =
  | SourceControlHost.SourceControlHost
  | Crypto.Crypto
  | HttpClient.HttpClient
  | FileSystem.FileSystem
  | Path.Path;

type DriverLoader = (
  scope: Scope.Scope,
) => Effect.Effect<SourceControlDriverInstance, never, DriverHostServices>;

// Each driver and its API/CLI clients form a large module graph, and most servers only ever talk to one host.
const buildWithLayer = <R, E>(
  layer: Layer.Layer<R, E, DriverHostServices>,
  makeDriver: Effect.Effect<SourceControlDriverInstance, never, R | DriverHostServices>,
  scope: Scope.Scope,
): Effect.Effect<SourceControlDriverInstance, never, DriverHostServices> =>
  Layer.buildWithScope(layer, scope).pipe(
    Effect.orDie,
    Effect.flatMap((services) => Effect.provide(makeDriver, services)),
  );

const DRIVERS: Readonly<Record<string, DriverLoader>> = {
  github: (scope) =>
    Effect.promise(() =>
      Promise.all([
        import("@t3tools/source-control-github/server/driver"),
        import("@t3tools/source-control-github/server/GitHubApi"),
        import("@t3tools/source-control-github/server/GitHubPullRequestApi"),
      ]),
    ).pipe(
      Effect.flatMap(([driverMod, apiMod, prApiMod]) =>
        // `GitHubApi.layerWithDependencies` carries the quota reserve and rate-limit pause every
        // GitHub reader shares; caching the built driver here ensures it is built at most once.
        buildWithLayer(
          prApiMod.layer.pipe(Layer.provideMerge(apiMod.layerWithDependencies)),
          driverMod.driver.make,
          scope,
        ),
      ),
    ),
  gitlab: (scope) =>
    Effect.promise(() =>
      Promise.all([
        import("@t3tools/source-control-gitlab/server/driver"),
        import("@t3tools/source-control-gitlab/server/GitLabCli"),
        import("@t3tools/source-control-gitlab/server/GitLabPullRequestCli"),
      ]),
    ).pipe(
      Effect.flatMap(([driverMod, cliMod, prCliMod]) =>
        buildWithLayer(
          prCliMod.layer.pipe(Layer.provideMerge(cliMod.layer)),
          driverMod.driver.make,
          scope,
        ),
      ),
    ),
  "azure-devops": (scope) =>
    Effect.promise(() =>
      Promise.all([
        import("@t3tools/source-control-azure-devops/server/driver"),
        import("@t3tools/source-control-azure-devops/server/AzureDevOpsCli"),
        import("@t3tools/source-control-azure-devops/server/AzureDevOpsPullRequestCli"),
      ]),
    ).pipe(
      Effect.flatMap(([driverMod, cliMod, prCliMod]) =>
        buildWithLayer(
          prCliMod.layer.pipe(Layer.provideMerge(cliMod.layer)),
          driverMod.driver.make,
          scope,
        ),
      ),
    ),
  bitbucket: (scope) =>
    Effect.promise(() =>
      Promise.all([
        import("@t3tools/source-control-bitbucket/server/driver"),
        import("@t3tools/source-control-bitbucket/server/BitbucketApi"),
        import("@t3tools/source-control-bitbucket/server/BitbucketPullRequestApi"),
      ]),
    ).pipe(
      Effect.flatMap(([driverMod, apiMod, prApiMod]) =>
        buildWithLayer(
          prApiMod.layer.pipe(Layer.provideMerge(apiMod.layer)),
          driverMod.driver.make,
          scope,
        ),
      ),
    ),
  forgejo: (scope) =>
    Effect.promise(() =>
      Promise.all([
        import("@t3tools/source-control-forgejo/server/driver"),
        import("@t3tools/source-control-forgejo/server/ForgejoCli"),
      ]),
    ).pipe(
      Effect.flatMap(([driverMod, cliMod]) =>
        buildWithLayer(cliMod.layer, driverMod.driver.make, scope),
      ),
    ),
  gitcafe: (scope) =>
    Effect.promise(() =>
      Promise.all([
        import("@t3tools/source-control-gitcafe/server/driver"),
        import("@t3tools/source-control-gitcafe/server/GitCafeApi"),
        import("@t3tools/source-control-gitcafe/server/GitCafeCredentials"),
      ]),
    ).pipe(
      Effect.flatMap(([driverMod, apiMod, credMod]) =>
        buildWithLayer(
          apiMod.layer.pipe(Layer.provideMerge(credMod.layer)),
          driverMod.driver.make,
          scope,
        ),
      ),
    ),
};

/** @public */
export const make = Effect.gen(function* () {
  const serverScope = yield* Effect.scope;
  const hostServices = yield* Effect.context<DriverHostServices>();
  const loaded = new Map<SourceControlProviderKind, SourceControlDriverInstance>();

  const build = Effect.fn("SourceControlDrivers.build")(function* (
    kind: SourceControlProviderKind,
    load: DriverLoader,
  ) {
    // A driver's state lives as long as the server, but an abandoned build leaves nothing behind.
    const scope = yield* Scope.fork(serverScope);
    const instance = yield* load(scope).pipe(
      Effect.provide(hostServices),
      Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, exit))),
    );
    loaded.set(kind, instance);
    return instance;
  });

  const builds = yield* Cache.makeWith(
    (driver: { readonly kind: SourceControlProviderKind; readonly load: DriverLoader }) =>
      build(driver.kind, driver.load),
    {
      capacity: Number.POSITIVE_INFINITY,
      // A failed import or build is retried by the next request instead of lasting until restart.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );

  const drivers = new Map(
    BUILT_IN_SOURCE_CONTROL_KINDS.flatMap((kind) => {
      const load = DRIVERS[kind];
      return load === undefined ? [] : [[kind, { kind, load }] as const];
    }),
  );
  const kinds = [...drivers.keys()];

  return SourceControlDrivers.of({
    kinds,
    get: Effect.fn("SourceControlDrivers.get")(function* (kind) {
      const driver = drivers.get(kind);
      return driver === undefined ? null : yield* Cache.get(builds, driver);
    }),
    loaded: () => kinds.flatMap((kind) => loaded.get(kind) ?? []),
  });
});

/** The lazy driver registry, plus the host port every driver runs against. */
export const layer = Layer.effect(SourceControlDrivers, make).pipe(
  Layer.provideMerge(ServerSourceControlHost.layer),
);
