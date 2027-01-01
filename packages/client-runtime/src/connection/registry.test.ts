import {
  type DesktopSshEnvironmentTarget,
  EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  type ExecutionEnvironmentDescriptor,
  type ServerConfig,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { RpcClient, RpcGroup } from "effect/rpc";

import * as ClientCapabilities from "../platform/capabilities.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import * as E2eClient from "../e2e/client.ts";
import { fakeMacPrimitives, memoryTrust } from "../e2e/fakeMac.test-fixtures.ts";
import { generateKeyPair } from "@t3tools/shared/e2e/primitives";
import * as Introductions from "./introductions.ts";
import { learnIntroductions } from "./introductions.ts";
import * as Base64Url from "effect/encoding/Base64Url";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  type ConnectionCatalogEntry,
  type ConnectionRegistration,
  type ConnectionRoute,
  OfflinePlatformRegistration,
  PrimaryConnectionRegistration,
  RelayConnectionRegistration,
  SshConnectionProfile,
  SshConnectionRegistration,
  type ConnectionCredential,
  type ConnectionProfile,
  type PlatformConnectionRegistration,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import type { RouteCheck } from "./driver.ts";
import { connectionRouteId, connectionRouteLabel } from "./routes.ts";
import { profileMissingError } from "./errors.ts";
import {
  ConnectionTransientError,
  ConnectionBlockedError,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  type ConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as Persistence from "../platform/persistence.ts";
import { PlatformConnectionSource } from "../platform/source.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as EnvironmentRegistry from "./registry.ts";
import {
  GitHubRoutingPermissions,
  type StoredGitHubRoutingPermission,
  makeGitHubRoutingPermissions,
} from "./githubRoutingPermissions.ts";
import * as RpcSession from "../rpc/session.ts";
import { subscribe } from "../rpc/client.ts";
import { awaitSendSession } from "../rpc/pendingSend.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import { watchDiscoveredCompatibility } from "./layer.ts";
import * as RelayEnvironmentDiscovery from "../relay/discovery.ts";
import type { RelayEnvironmentStatusResponse } from "@t3tools/contracts/relay";
import { runDesktopCommitWithReconnectObserver } from "../state/server.ts";
import { v2Projection, v2ShellSnapshot, v2ThreadId } from "../state/orchestrationV2TestFixtures.ts";
import { makeEnvironmentShellState } from "../state/shell.ts";
import { ShellSnapshotLoader } from "../state/shellSnapshotHttp.ts";
import { ThreadSnapshotLoader } from "../state/threadSnapshotHttp.ts";
import { makeEnvironmentThreadState } from "../state/threads.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const SECOND_TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-2"),
  label: "Second environment",
  httpBaseUrl: "https://environment-2.example.test",
  wsBaseUrl: "wss://environment-2.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: TARGET,
};

const RELAY_TARGET = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("environment-relay"),
  label: "Relay environment",
});
const SECOND_RELAY_TARGET = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("environment-relay-2"),
  label: "Second relay environment",
});

const BEARER_TARGET = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("environment-bearer"),
  label: "Bearer environment",
  connectionId: "bearer-connection",
});
const BEARER_PROFILE = new BearerConnectionProfile({
  connectionId: BEARER_TARGET.connectionId,
  environmentId: BEARER_TARGET.environmentId,
  label: BEARER_TARGET.label,
  httpBaseUrl: "https://bearer.example.test",
  wsBaseUrl: "wss://bearer.example.test",
});
const BEARER_CREDENTIAL = new BearerConnectionCredential({
  token: "bearer-token",
});

const SSH_TARGET: DesktopSshEnvironmentTarget = {
  alias: "test",
  hostname: "test.example.test",
  username: "developer",
  port: 22,
};
const SSH_CONNECTION = new SshConnectionTarget({
  environmentId: EnvironmentId.make("environment-ssh"),
  label: "SSH environment",
  connectionId: "ssh-connection",
});
const SSH_PROFILE = new SshConnectionProfile({
  connectionId: SSH_CONNECTION.connectionId,
  environmentId: SSH_CONNECTION.environmentId,
  label: SSH_CONNECTION.label,
  target: SSH_TARGET,
});

const CACHED_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  ...v2ShellSnapshot,
  snapshotSequence: 1,
};

interface SessionControl {
  readonly closed: Deferred.Deferred<never, ConnectionTransientError>;
}

const makeHarness = Effect.fn("TestEnvironmentRegistry.makeHarness")(function* (
  initialTargets: ReadonlyArray<ConnectionTarget>,
  initialProfiles: ReadonlyArray<ConnectionProfile> = [],
  initialCredentials: ReadonlyArray<readonly [string, ConnectionCredential]> = [],
  options?: {
    readonly prepareError?: ConnectionBlockedError;
    readonly beforeSessionConnect?: (environmentId: EnvironmentId) => Effect.Effect<void>;
    readonly beforeSessionRelease?: (environmentId: EnvironmentId) => Effect.Effect<void>;
    readonly makeClient?: (
      prepared: PreparedConnection,
    ) => Effect.Effect<Partial<RpcSession.RpcSession["client"]>, never, Scope.Scope>;
    readonly beforeRegistrationRegister?: (
      registration: ConnectionRegistration,
    ) => Effect.Effect<void, Persistence.ConnectionPersistenceError>;
    readonly beforeRegistrationRemove?: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, Persistence.ConnectionPersistenceError>;
    readonly checkRoute?: (route: ConnectionRoute) => RouteCheck;
    readonly prepareRoute?: (target: ConnectionTarget) => ConnectionBlockedError | undefined;
    /** Runs before preparing a route; may suspend to hold an attempt in flight. */
    readonly beforePrepareRoute?: (
      target: ConnectionTarget,
    ) => Effect.Effect<ConnectionBlockedError | ConnectionTransientError | undefined>;
    readonly initialDisabled?: ReadonlyArray<EnvironmentId>;
    /** Direct addresses the connected server reports. */
    readonly directEndpoints?: ServerConfig["directEndpoints"];
    /** The config snapshots a route's session delivers, as they arrive. */
    readonly configSnapshots?: (
      target: ConnectionTarget,
    ) => Stream.Stream<ServerConfig> | undefined;
    /** Routes whose connection is end-to-end encrypted. */
    readonly encrypted?: (target: ConnectionTarget) => boolean;
    readonly removedElsewhere?: Stream.Stream<EnvironmentId>;
    readonly changedElsewhere?: Stream.Stream<ReadonlySet<EnvironmentId>>;
    /** Runs before each read of the saved list. */
    readonly beforeList?: Effect.Effect<void, Persistence.ConnectionPersistenceError>;
  },
) {
  const storedTargets = yield* Ref.make<ReadonlyArray<ConnectionTarget>>(initialTargets);
  const shellCache = yield* Ref.make(new Map([[TARGET.environmentId, CACHED_SNAPSHOT]]));
  const savedThreads = yield* Ref.make<ReadonlyArray<EnvironmentId>>([]);
  const cacheClears = yield* Ref.make<ReadonlyArray<EnvironmentId>>([]);
  const ownedDataClears = yield* Ref.make<ReadonlyArray<EnvironmentId>>([]);
  const sessions = yield* Ref.make<ReadonlyArray<SessionControl>>([]);
  const releasedSessions = yield* Ref.make(0);
  const storedProfiles = yield* Ref.make(
    new Map(initialProfiles.map((profile) => [profile.connectionId, profile])),
  );
  const profileReadCount = yield* Ref.make(0);
  const storedCredentials = yield* Ref.make(new Map(initialCredentials));
  const storedRemoteTokens = yield* Ref.make(
    new Map([
      [
        SSH_CONNECTION.environmentId,
        new TokenStore.RemoteDpopAccessToken({
          environmentId: SSH_CONNECTION.environmentId,
          label: SSH_CONNECTION.label,
          endpoint: {
            httpBaseUrl: "https://ssh.example.test",
            wsBaseUrl: "wss://ssh.example.test",
            providerKind: "cloudflare_tunnel",
          },
          accessToken: "cached-token",
          expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
          dpopThumbprint: "thumbprint",
        }),
      ],
    ]),
  );
  const disconnectedSshTargets = yield* Ref.make<ReadonlyArray<DesktopSshEnvironmentTarget>>([]);

  const storedDisabled = yield* Ref.make<ReadonlySet<EnvironmentId>>(
    new Set(options?.initialDisabled ?? []),
  );
  const targetStore = Persistence.ConnectionTargetStore.of({
    ...(options?.removedElsewhere ? { removedElsewhere: options.removedElsewhere } : {}),
    ...(options?.changedElsewhere ? { changedElsewhere: options.changedElsewhere } : {}),
    list: Effect.andThen(options?.beforeList ?? Effect.void, Ref.get(storedTargets)),
    listDisabled: Ref.get(storedDisabled).pipe(Effect.map((ids) => [...ids])),
  });
  const registrationStore = Persistence.ConnectionRegistrationStore.of({
    register: (registration, routes) =>
      Effect.gen(function* () {
        yield* options?.beforeRegistrationRegister?.(registration) ?? Effect.void;
        yield* Ref.update(storedTargets, (current) =>
          replaceRoutes(current, registration.target.environmentId, routes),
        );
        switch (registration._tag) {
          case "RelayConnectionRegistration":
            return;
          case "BearerConnectionRegistration":
            yield* Ref.update(storedProfiles, (current) => {
              const next = new Map(current);
              next.set(registration.profile.connectionId, registration.profile);
              return next;
            });
            yield* Ref.update(storedCredentials, (current) => {
              const next = new Map(current);
              next.set(registration.target.connectionId, registration.credential);
              return next;
            });
            return;
          case "SshConnectionRegistration":
            yield* Ref.update(storedProfiles, (current) => {
              const next = new Map(current);
              next.set(registration.profile.connectionId, registration.profile);
              return next;
            });
        }
      }),
    setRoutes: (environmentId, routes) =>
      Ref.update(storedTargets, (current) => replaceRoutes(current, environmentId, routes)),
    remove: (environmentId) =>
      Effect.gen(function* () {
        yield* options?.beforeRegistrationRemove?.(environmentId) ?? Effect.void;
        const removed = (yield* Ref.get(storedTargets)).filter(
          (target) => target.environmentId === environmentId,
        );
        yield* Ref.update(storedTargets, (current) =>
          current.filter((target) => target.environmentId !== environmentId),
        );
        for (const target of removed) {
          if (target._tag === "BearerConnectionTarget" || target._tag === "SshConnectionTarget") {
            yield* Ref.update(storedProfiles, (current) => {
              const next = new Map(current);
              next.delete(target.connectionId);
              return next;
            });
            yield* Ref.update(storedCredentials, (current) => {
              const next = new Map(current);
              next.delete(target.connectionId);
              return next;
            });
          }
        }
        yield* Ref.update(storedRemoteTokens, (current) => {
          const next = new Map(current);
          next.delete(environmentId);
          return next;
        });
      }),
    setEnabled: (environmentId, enabled) =>
      Ref.update(storedDisabled, (current) => {
        const next = new Set(current);
        if (enabled) {
          next.delete(environmentId);
        } else {
          next.add(environmentId);
        }
        return next;
      }),
  });
  const cacheStore = Persistence.EnvironmentCacheStore.of({
    loadShell: (environmentId) =>
      Ref.get(shellCache).pipe(
        Effect.map((cache) => Option.fromUndefinedOr(cache.get(environmentId))),
      ),
    saveShell: (environmentId, snapshot) =>
      Ref.update(shellCache, (current) => {
        const next = new Map(current);
        next.set(environmentId, snapshot);
        return next;
      }),
    loadThread: (_environmentId, _threadId) => Effect.succeedNone,
    saveThread: (environmentId, _thread) =>
      Ref.update(savedThreads, (current) => [...current, environmentId]),
    removeThread: (_environmentId, _threadId) => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: (environmentId) =>
      Ref.update(shellCache, (current) => {
        const next = new Map(current);
        next.delete(environmentId);
        return next;
      }).pipe(
        Effect.andThen(Ref.update(savedThreads, (ids) => ids.filter((id) => id !== environmentId))),
        Effect.andThen(
          Ref.update(cacheClears, (environmentIds) => [...environmentIds, environmentId]),
        ),
      ),
  });
  const ownedDataCleanup = Persistence.EnvironmentOwnedDataCleanup.of({
    clear: (environmentId) =>
      Ref.update(ownedDataClears, (environmentIds) => [...environmentIds, environmentId]),
  });
  const networkStatus = yield* SubscriptionRef.make<"unknown" | "offline" | "online">("online");
  const connectivity = Connectivity.Connectivity.of({
    status: SubscriptionRef.get(networkStatus),
    changes: SubscriptionRef.changes(networkStatus),
  });
  const profileStore = ConnectionProfileStore.ConnectionProfileStore.of({
    get: (connectionId) =>
      Ref.update(profileReadCount, (count) => count + 1).pipe(
        Effect.andThen(Ref.get(storedProfiles)),
        Effect.map((current) => Option.fromUndefinedOr(current.get(connectionId))),
      ),
    put: (profile) =>
      Ref.update(storedProfiles, (current) => {
        const next = new Map(current);
        next.set(profile.connectionId, profile);
        return next;
      }),
    remove: (connectionId) =>
      Ref.update(storedProfiles, (current) => {
        const next = new Map(current);
        next.delete(connectionId);
        return next;
      }),
  });
  const credentialStore = ConnectionCredentialStore.ConnectionCredentialStore.of({
    get: (connectionId) =>
      Ref.get(storedCredentials).pipe(
        Effect.map((current) => Option.fromUndefinedOr(current.get(connectionId))),
      ),
    put: (connectionId, credential) =>
      Ref.update(storedCredentials, (current) => {
        const next = new Map(current);
        next.set(connectionId, credential);
        return next;
      }),
    remove: (connectionId) =>
      Ref.update(storedCredentials, (current) => {
        const next = new Map(current);
        next.delete(connectionId);
        return next;
      }),
  });
  const tokenStore = TokenStore.RemoteDpopAccessTokenStore.of({
    get: (environmentId) =>
      Ref.get(storedRemoteTokens).pipe(
        Effect.map((current) => Option.fromUndefinedOr(current.get(environmentId))),
      ),
    put: (token) =>
      Ref.update(storedRemoteTokens, (current) => {
        const next = new Map(current);
        next.set(token.environmentId, token);
        return next;
      }),
    remove: (environmentId) =>
      Ref.update(storedRemoteTokens, (current) => {
        const next = new Map(current);
        next.delete(environmentId);
        return next;
      }),
  });
  const sshGateway = ClientCapabilities.SshEnvironmentGateway.of({
    provision: () => Effect.die(new Error("SSH provisioning is not used.")),
    prepare: () => Effect.die(new Error("SSH preparation is not used.")),
    disconnect: (target) => Ref.update(disconnectedSshTargets, (current) => [...current, target]),
  });
  const connectedRoutes = yield* Ref.make<ReadonlyArray<string>>([]);
  const checkRoute = (route: ConnectionRoute) =>
    Effect.succeed(options?.checkRoute?.(route) ?? "unchecked");
  const connectRoute = (entry: ConnectionCatalogEntry, route: ConnectionRoute) =>
    Effect.gen(function* () {
      const target = route.target;
      const credential =
        target._tag === "BearerConnectionTarget"
          ? yield* credentialStore.get(target.connectionId)
          : Option.none();
      const prepared: PreparedConnection = {
        ...PREPARED,
        environmentId: target.environmentId,
        label: target.label,
        httpAuthorization: Option.isSome(credential)
          ? { _tag: "Bearer", token: credential.value.token }
          : null,
        target,
        ...(options?.encrypted?.(target) === true ? { e2e: true as const } : {}),
      };
      const configSnapshots = options?.configSnapshots?.(target);
      if (options?.prepareError) return yield* options.prepareError;
      const heldError = options?.beforePrepareRoute
        ? yield* options.beforePrepareRoute(target)
        : undefined;
      if (heldError !== undefined) return yield* heldError;
      const routeError = options?.prepareRoute?.(target);
      if (routeError !== undefined) return yield* routeError;
      yield* Ref.update(connectedRoutes, (current) => [...current, connectionRouteId(target)]);
      yield* options?.beforeSessionConnect?.(target.environmentId) ?? Effect.void;
      const closed = yield* Deferred.make<never, ConnectionTransientError>();
      yield* Ref.update(sessions, (current) => [...current, { closed }]);
      const session = yield* Effect.acquireRelease(
        Effect.succeed({
          client: (options?.makeClient
            ? yield* options.makeClient(prepared)
            : {}) as RpcSession.RpcSession["client"],
          initialConfig:
            options?.directEndpoints === undefined
              ? Effect.die(new Error("Config is not used by registry tests."))
              : Effect.succeed({ directEndpoints: options.directEndpoints } as ServerConfig),
          ...(configSnapshots === undefined ? {} : { configSnapshots }),
          subscribeServerConfig: () =>
            Stream.die(new Error("Config is not used by registry tests.")),
          ready: Effect.void,
          probe: Effect.void,
          closed: Deferred.await(closed),
        } satisfies RpcSession.RpcSession),
        () =>
          (options?.beforeSessionRelease?.(target.environmentId) ?? Effect.void).pipe(
            Effect.andThen(Ref.update(releasedSessions, (count) => count + 1)),
          ),
      );
      yield* session.ready;
      return { prepared, session };
    });
  const driver = ConnectionDriver.ConnectionDriver.of({
    connect: (entry, reportProgress) =>
      reportProgress({ stage: "preparing" }).pipe(
        Effect.andThen(
          ConnectionDriver.connectOverRoutes(entry, checkRoute, (route) =>
            connectRoute(entry, route),
          ),
        ),
      ),
    checkRoute: (_entry, route) => checkRoute(route),
    preflight: (_entry, route) =>
      checkRoute(route).pipe(Effect.map((check) => check === "answered")),
  });

  const layerCache = Layer.succeed(Persistence.EnvironmentCacheStore, cacheStore);
  const layer = EnvironmentRegistry.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Persistence.ConnectionTargetStore, targetStore),
        Layer.succeed(Persistence.ConnectionRegistrationStore, registrationStore),
        Layer.succeed(ConnectionProfileStore.ConnectionProfileStore, profileStore),
        Layer.succeed(ConnectionCredentialStore.ConnectionCredentialStore, credentialStore),
        Layer.succeed(TokenStore.RemoteDpopAccessTokenStore, tokenStore),
        Layer.succeed(ClientCapabilities.SshEnvironmentGateway, sshGateway),
        Layer.succeed(Connectivity.Connectivity, connectivity),
        Layer.succeed(
          ConnectionWakeups.ConnectionWakeups,
          ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
        ),
        Layer.succeed(ConnectionDriver.ConnectionDriver, driver),
        layerCache,
        Layer.succeed(Persistence.EnvironmentOwnedDataCleanup, ownedDataCleanup),
      ),
    ),
  );

  return {
    layer,
    layerCache,
    storedTargets,
    shellCache,
    savedThreads,
    cacheClears,
    ownedDataClears,
    sessions,
    releasedSessions,
    storedProfiles,
    profileReadCount,
    storedCredentials,
    storedRemoteTokens,
    storedDisabled,
    disconnectedSshTargets,
    networkStatus,
    connectedRoutes,
  };
});

function routesOf(targets: ReadonlyArray<ConnectionTarget>, environmentId: EnvironmentId) {
  return targets.filter((target) => target.environmentId === environmentId);
}

function hasRoutes(targets: ReadonlyArray<ConnectionTarget>, environmentId: EnvironmentId) {
  return routesOf(targets, environmentId).length > 0;
}

function replaceRoutes(
  current: ReadonlyArray<ConnectionTarget>,
  environmentId: EnvironmentId,
  routes: ReadonlyArray<ConnectionTarget>,
): ReadonlyArray<ConnectionTarget> {
  const firstIndex = current.findIndex((target) => target.environmentId === environmentId);
  const others = current.filter((target) => target.environmentId !== environmentId);
  const insertAt =
    firstIndex === -1
      ? others.length
      : current.slice(0, firstIndex).filter((target) => target.environmentId !== environmentId)
          .length;
  return [...others.slice(0, insertAt), ...routes, ...others.slice(insertAt)];
}

function awaitConnectionState(
  registry: EnvironmentRegistry.EnvironmentRegistry["Service"],
  environmentId: EnvironmentId,
  predicate: (state: SupervisorConnectionState) => boolean,
) {
  return Effect.gen(function* () {
    const current = yield* registry.state(environmentId);
    if (predicate(current)) {
      return current;
    }
    return yield* registry
      .stateChanges(environmentId)
      .pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));
  });
}

describe("EnvironmentRegistry", () => {
  it.effect("replays connected state when arming a desktop commit observer", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([TARGET]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        const commits = yield* Ref.make(0);
        const result = yield* runDesktopCommitWithReconnectObserver(
          registry.stateChanges(TARGET.environmentId),
          Ref.update(commits, (count) => count + 1).pipe(
            Effect.andThen(Effect.fail("commit refused")),
          ),
        ).pipe(Effect.flip, Effect.timeout("1 second"));

        expect(result).toBe("commit refused");
        expect(yield* Ref.get(commits)).toBe(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("does not acquire a session after the registry scope has already closed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([TARGET]);
      const registryScope = yield* Scope.make();
      const context = yield* Layer.build(harness.layer).pipe(Scope.provide(registryScope));
      const registry = Context.get(context, EnvironmentRegistry.EnvironmentRegistry);
      const dispatcher = new Scheduler.MixedScheduler("sync", () => () => {}).makeDispatcher();
      const scheduler: Scheduler.Scheduler = {
        executionMode: "sync",
        shouldYield: () => false,
        makeDispatcher: () => dispatcher,
      };

      yield* Scope.close(registryScope, Exit.void);
      yield* registry.start.pipe(Effect.provideService(Scheduler.Scheduler, scheduler));
      dispatcher.flush();

      expect(yield* Ref.get(harness.sessions)).toHaveLength(0);
      expect(yield* Ref.get(harness.releasedSessions)).toBe(0);
    }),
  );

  it.effect("hydrates connection profiles into catalog entries", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([SSH_CONNECTION], [SSH_PROFILE]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const entry = (yield* SubscriptionRef.get(registry.entries)).get(
          SSH_CONNECTION.environmentId,
        );

        expect(entry?.target).toEqual(SSH_CONNECTION);
        expect(Option.getOrThrow(entry?.profile ?? Option.none())).toEqual(SSH_PROFILE);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("publishes network status changes independently of connection state", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const offline = yield* Effect.forkChild(
          SubscriptionRef.changes(registry.networkStatus).pipe(
            Stream.filter((status) => status === "offline"),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          ),
        );

        yield* SubscriptionRef.set(harness.networkStatus, "offline");

        expect(yield* Fiber.join(offline)).toBe("offline");
        expect(yield* SubscriptionRef.get(registry.networkStatus)).toBe("offline");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("starts persisted environments independently", () =>
    Effect.gen(function* () {
      const bothLoadsStarted = yield* Deferred.make<void>();
      const releaseLoads = yield* Deferred.make<void>();
      const loadCount = yield* Ref.make(0);
      const harness = yield* makeHarness([TARGET, SECOND_TARGET], [], [], {
        beforeSessionConnect: () =>
          Ref.updateAndGet(loadCount, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 2 ? Deferred.succeed(bothLoadsStarted, undefined) : Effect.void,
            ),
            Effect.andThen(Deferred.await(releaseLoads)),
          ),
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const start = yield* Effect.forkChild(registry.start);

        yield* Deferred.await(bothLoadsStarted).pipe(Effect.timeout("1 second"));
        yield* Deferred.succeed(releaseLoads, undefined);
        yield* Fiber.join(start);

        expect(yield* Ref.get(loadCount)).toBe(2);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("does not expose a persisted environment as disconnected while it starts", () =>
    Effect.gen(function* () {
      const connectionStarted = yield* Deferred.make<void>();
      const finishConnection = yield* Deferred.make<void>();
      const harness = yield* makeHarness([TARGET], [], [], {
        beforeSessionConnect: () =>
          Deferred.succeed(connectionStarted, undefined).pipe(
            Effect.andThen(Deferred.await(finishConnection)),
          ),
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        expect((yield* registry.state(TARGET.environmentId)).phase).toBe("connecting");

        yield* Deferred.await(connectionStarted);
        expect((yield* registry.state(TARGET.environmentId)).phase).toBe("connecting");
        yield* Deferred.succeed(finishConnection, undefined);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("exposes the current RPC generation to late query subscribers", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([TARGET]);
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        const generation = yield* registry
          .runStream(
            TARGET.environmentId,
            Stream.unwrap(
              EnvironmentSupervisor.EnvironmentSupervisor.pipe(
                Effect.map((supervisor) =>
                  Stream.concat(
                    Stream.fromEffect(SubscriptionRef.get(supervisor.state)),
                    SubscriptionRef.changes(supervisor.state),
                  ).pipe(
                    Stream.filterMap((state) =>
                      state.phase === "connected"
                        ? Result.succeed(state.generation)
                        : Result.failVoid,
                    ),
                    Stream.changes,
                  ),
                ),
              ),
            ),
          )
          .pipe(Stream.runHead, Effect.map(Option.getOrThrow));

        expect(generation).toBe(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("drops a connected computer removed in another tab without deleting it again", () =>
    Effect.gen(function* () {
      const removed = yield* Queue.unbounded<EnvironmentId>();
      const harness = yield* makeHarness([TARGET], [], [], {
        removedElsewhere: Stream.fromQueue(removed),
        beforeRegistrationRemove: () => Effect.die("must not write a second removal"),
      });
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        yield* Ref.set(harness.storedTargets, []);
        yield* Queue.offer(removed, TARGET.environmentId);
        yield* SubscriptionRef.changes(registry.entries).pipe(
          Stream.filter((entries) => !entries.has(TARGET.environmentId)),
          Stream.runHead,
        );
        expect((yield* SubscriptionRef.get(registry.entries)).has(TARGET.environmentId)).toBe(
          false,
        );
        expect(yield* Ref.get(harness.releasedSessions)).toBe(1);
        expect(yield* Ref.get(harness.cacheClears)).toEqual([]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("preserves cached data on connection failure and clears it on explicit removal", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([TARGET]);
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        const controls = yield* Ref.get(harness.sessions);
        expect(controls).toHaveLength(1);
        const active = controls[0];
        expect(active).toBeDefined();
        expect((yield* Ref.get(harness.shellCache)).get(TARGET.environmentId)).toEqual(
          CACHED_SNAPSHOT,
        );

        const retryFiber = yield* Effect.forkChild(
          awaitConnectionState(
            registry,
            TARGET.environmentId,
            (state) => state.phase === "backoff",
          ),
        );
        yield* Effect.yieldNow;
        yield* Deferred.fail(
          active!.closed,
          new ConnectionTransientError({
            reason: "transport",
            detail: "Disconnected.",
          }),
        );
        yield* Fiber.join(retryFiber);
        expect((yield* Ref.get(harness.shellCache)).get(TARGET.environmentId)).toEqual(
          CACHED_SNAPSHOT,
        );

        yield* registry.remove(TARGET.environmentId);
        expect(hasRoutes(yield* Ref.get(harness.storedTargets), TARGET.environmentId)).toBe(false);
        expect((yield* Ref.get(harness.shellCache)).has(TARGET.environmentId)).toBe(false);
        expect(yield* Ref.get(harness.cacheClears)).toEqual([TARGET.environmentId]);
        expect((yield* SubscriptionRef.get(registry.entries)).has(TARGET.environmentId)).toBe(
          false,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("saves neither the list nor an open chat of a computer that was removed", () =>
    Effect.gen(function* () {
      const ended = { list: 0, chat: 0 };
      // The computer takes a moment to end a subscription, so both close after the cache is cleared.
      const answer = (kind: keyof typeof ended, items: ReadonlyArray<unknown>) => () =>
        Stream.fromIterable(items).pipe(
          Stream.concat(Stream.never),
          Stream.ensuring(
            Effect.sleep("10 millis").pipe(Effect.andThen(Effect.sync(() => ended[kind]++))),
          ),
        );
      const harness = yield* makeHarness([TARGET], [], [], {
        directEndpoints: [],
        makeClient: () =>
          Effect.succeed({
            [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: answer("list", [
              { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 5 } },
            ]),
            [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: answer("chat", [
              { kind: "snapshot", snapshotSequence: 5, projection: v2Projection },
            ]),
          } as never),
      });
      const layerStores = Layer.mergeAll(
        harness.layerCache,
        Layer.succeed(Persistence.BootSyncCursorStore, {
          readSync: () => undefined,
          save: () => Effect.void,
        }),
        Layer.succeed(ShellSnapshotLoader, { load: () => Effect.succeedNone }),
        Layer.succeed(ThreadSnapshotLoader, {
          load: () => Effect.succeed({ _tag: "unavailable" as const }),
        }),
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        /** Keeps `state` open like a mounted view, and returns once the computer's copy is in. */
        const follow = Effect.fnUntraced(function* <A, E, R>(
          state: Effect.Effect<SubscriptionRef.SubscriptionRef<A>, E, R>,
          arrived: (value: A) => boolean,
        ) {
          const ready = yield* Deferred.make<void>();
          yield* registry
            .followStream(
              TARGET.environmentId,
              Stream.unwrap(state.pipe(Effect.map(SubscriptionRef.changes))),
            )
            .pipe(
              Stream.runForEach((value) =>
                arrived(value) ? Deferred.succeed(ready, undefined) : Effect.void,
              ),
              Effect.forkScoped,
            );
          yield* Deferred.await(ready);
        });
        yield* follow(makeEnvironmentShellState(), ({ snapshot }) =>
          Option.exists(snapshot, ({ snapshotSequence }) => snapshotSequence === 5),
        );
        yield* follow(makeEnvironmentThreadState(v2ThreadId), ({ data }) => Option.isSome(data));

        yield* registry.remove(TARGET.environmentId);
        yield* TestClock.adjust("1 second");

        expect(ended.list).toBeGreaterThan(0);
        expect(ended.chat).toBeGreaterThan(0);
        expect((yield* Ref.get(harness.shellCache)).has(TARGET.environmentId)).toBe(false);
        expect(yield* Ref.get(harness.savedThreads)).toEqual([]);
      }).pipe(Effect.provide(Layer.merge(harness.layer, layerStores)), Effect.scoped);
    }),
  );

  it.effect(
    "follows another window's additions, labels and removal without restarting healthy sessions",
    () =>
      Effect.gen(function* () {
        const changes = yield* Queue.unbounded<ReadonlySet<EnvironmentId>>();
        const removals = yield* Queue.unbounded<EnvironmentId>();
        const harness = yield* makeHarness([RELAY_TARGET], [BEARER_PROFILE], [], {
          changedElsewhere: Stream.fromQueue(changes),
          removedElsewhere: Stream.fromQueue(removals),
          initialDisabled: [SECOND_RELAY_TARGET.environmentId],
          beforeRegistrationRegister: () => Effect.die("must not echo a save"),
          beforeRegistrationRemove: () => Effect.die("must not echo a removal"),
        });
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* registry.start;
          const id = RELAY_TARGET.environmentId;
          yield* awaitConnectionState(registry, id, (state) => state.phase === "connected");
          const supervisor = yield* registry.run(id, EnvironmentSupervisor.EnvironmentSupervisor);
          const renamed = new RelayConnectionTarget({ ...RELAY_TARGET, label: "Renamed" });
          yield* Ref.set(harness.storedTargets, [renamed, BEARER_TARGET, SECOND_RELAY_TARGET]);
          yield* Queue.offer(changes, new Set([id]));
          yield* SubscriptionRef.changes(registry.entries).pipe(
            Stream.filter(
              (entries) => entries.size === 3 && entries.get(id)?.target.label === "Renamed",
            ),
            Stream.runHead,
          );
          const entries = yield* SubscriptionRef.get(registry.entries);
          expect(entries.get(SECOND_RELAY_TARGET.environmentId)?.enabled).toBe(false);
          expect(Option.getOrThrow(entries.get(BEARER_TARGET.environmentId)!.profile)).toEqual(
            BEARER_PROFILE,
          );
          yield* awaitConnectionState(
            registry,
            BEARER_TARGET.environmentId,
            (state) => state.phase === "connected",
          );
          expect(yield* registry.run(id, EnvironmentSupervisor.EnvironmentSupervisor)).toBe(
            supervisor,
          );
          expect(yield* Ref.get(harness.releasedSessions)).toBe(0);
          expect(yield* Ref.get(harness.sessions)).toHaveLength(2);
          yield* Ref.set(harness.storedTargets, [renamed, SECOND_RELAY_TARGET]);
          yield* Queue.offer(removals, BEARER_TARGET.environmentId);
          yield* SubscriptionRef.changes(registry.entries).pipe(
            Stream.filter((entries) => !entries.has(BEARER_TARGET.environmentId)),
            Stream.runHead,
          );
          expect(yield* Ref.get(harness.releasedSessions)).toBe(1);
          expect(yield* registry.run(id, EnvironmentSupervisor.EnvironmentSupervisor)).toBe(
            supervisor,
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("renaming a saved computer in this window keeps its healthy session", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([RELAY_TARGET]);
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const id = RELAY_TARGET.environmentId;
        yield* registry.start;
        yield* awaitConnectionState(registry, id, (state) => state.phase === "connected");
        yield* registry.register(
          new RelayConnectionRegistration({
            target: new RelayConnectionTarget({ ...RELAY_TARGET, label: "Studio" }),
          }),
        );
        expect((yield* Ref.get(harness.storedTargets))[0]?.label).toBe("Studio");
        expect((yield* SubscriptionRef.get(registry.entries)).get(id)?.target.label).toBe("Studio");
        expect(yield* Ref.get(harness.releasedSessions)).toBe(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect.each([
    ["a fresh sign-in", [BEARER_TARGET.environmentId]],
    ["any change", []],
  ] as const)("uses %s in another window to retry just the blocked computer", ([, signIns]) =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ReadonlySet<EnvironmentId>>();
      let signedIn = false;
      const id = BEARER_TARGET.environmentId;
      const harness = yield* makeHarness([BEARER_TARGET, RELAY_TARGET], [BEARER_PROFILE], [], {
        changedElsewhere: Stream.fromQueue(changes),
        prepareRoute: (target) =>
          target.environmentId === id && !signedIn
            ? new ConnectionBlockedError({ reason: "authentication", detail: "signed out" })
            : undefined,
      });
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(registry, id, (state) => state.phase === "blocked");
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        signedIn = true;
        yield* Queue.offer(changes, new Set(signIns));
        yield* awaitConnectionState(registry, id, (state) => state.phase === "connected");
        expect(yield* Ref.get(harness.releasedSessions)).toBe(0);
        expect(yield* Ref.get(harness.sessions)).toHaveLength(2);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  const MOVED_TARGET = new BearerConnectionTarget({
    ...BEARER_TARGET,
    connectionId: "moved-connection",
  });
  const MOVED_PROFILE = new BearerConnectionProfile({
    ...BEARER_PROFILE,
    connectionId: MOVED_TARGET.connectionId,
    httpBaseUrl: "https://moved.example.test",
    wsBaseUrl: "wss://moved.example.test",
  });

  it.effect.each(["blocked", "backoff"] as const)(
    "reaches a %s computer at the address another window saved for it",
    (phase) =>
      Effect.gen(function* () {
        const changes = yield* Queue.unbounded<ReadonlySet<EnvironmentId>>();
        const id = BEARER_TARGET.environmentId;
        const harness = yield* makeHarness([BEARER_TARGET], [BEARER_PROFILE], [], {
          changedElsewhere: Stream.fromQueue(changes),
          beforePrepareRoute: (target) =>
            Effect.succeed(
              connectionRouteId(target) === MOVED_TARGET.connectionId
                ? undefined
                : phase === "blocked"
                  ? new ConnectionBlockedError({ reason: "configuration", detail: "gone" })
                  : new ConnectionTransientError({ reason: "timeout", detail: "gone" }),
            ),
        });
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* registry.start;
          yield* awaitConnectionState(registry, id, (state) => state.phase === phase);
          yield* Ref.set(harness.storedTargets, [MOVED_TARGET]);
          yield* Ref.set(harness.storedProfiles, new Map([["moved-connection", MOVED_PROFILE]]));
          yield* Queue.offer(changes, new Set());
          yield* awaitConnectionState(registry, id, (state) => state.phase === "connected");
          expect(yield* Ref.get(harness.connectedRoutes)).toEqual([MOVED_TARGET.connectionId]);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("keeps a healthy session when its address changes elsewhere, and redials there", () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ReadonlySet<EnvironmentId>>();
      const id = BEARER_TARGET.environmentId;
      const harness = yield* makeHarness([BEARER_TARGET], [BEARER_PROFILE], [], {
        changedElsewhere: Stream.fromQueue(changes),
      });
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(registry, id, (state) => state.phase === "connected");
        yield* Ref.set(harness.storedTargets, [MOVED_TARGET]);
        yield* Ref.set(harness.storedProfiles, new Map([["moved-connection", MOVED_PROFILE]]));
        yield* Queue.offer(changes, new Set([id]));
        yield* SubscriptionRef.changes(registry.entries).pipe(
          Stream.filter((entries) => entries.get(id)?.target === MOVED_TARGET),
          Stream.runHead,
        );
        expect(yield* Ref.get(harness.releasedSessions)).toBe(0);
        yield* Deferred.fail(
          (yield* Ref.get(harness.sessions))[0]!.closed,
          new ConnectionTransientError({ reason: "transport", detail: "dropped" }),
        );
        yield* awaitConnectionState(
          registry,
          id,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(yield* Ref.get(harness.connectedRoutes)).toEqual([
          BEARER_TARGET.connectionId,
          MOVED_TARGET.connectionId,
        ]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("a sign-in saved elsewhere also helps an attempt already under way", () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ReadonlySet<EnvironmentId>>();
      const trying = yield* Deferred.make<void>();
      const refuse = yield* Deferred.make<void>();
      const id = BEARER_TARGET.environmentId;
      let attempts = 0;
      const harness = yield* makeHarness([BEARER_TARGET], [BEARER_PROFILE], [], {
        changedElsewhere: Stream.fromQueue(changes),
        beforePrepareRoute: () =>
          Effect.gen(function* () {
            if (++attempts > 1) return undefined;
            yield* Deferred.succeed(trying, undefined);
            yield* Deferred.await(refuse);
            return new ConnectionBlockedError({ reason: "authentication", detail: "replaced" });
          }),
      });
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* Deferred.await(trying);
        yield* Ref.set(harness.storedTargets, [BEARER_TARGET, RELAY_TARGET]);
        yield* Queue.offer(changes, new Set([id]));
        yield* SubscriptionRef.changes(registry.entries).pipe(
          Stream.filter((entries) => entries.has(RELAY_TARGET.environmentId)),
          Stream.runHead,
        );
        yield* Deferred.succeed(refuse, undefined);
        yield* awaitConnectionState(registry, id, (state) => state.phase === "connected");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("follows a change that arrives while this window saves the same computer", () =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ReadonlySet<EnvironmentId>>();
      const saving = yield* Deferred.make<void>();
      const save = yield* Deferred.make<void>();
      const id = BEARER_TARGET.environmentId;
      const harness = yield* makeHarness(
        [BEARER_TARGET],
        [BEARER_PROFILE],
        [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
        {
          changedElsewhere: Stream.fromQueue(changes),
          beforeRegistrationRegister: () =>
            Deferred.succeed(saving, undefined).pipe(Effect.andThen(Deferred.await(save))),
        },
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(registry, id, (state) => state.phase === "connected");
        const rename = yield* Effect.forkChild(
          registry.register(
            new BearerConnectionRegistration({
              target: new BearerConnectionTarget({ ...BEARER_TARGET, label: "Studio" }),
              profile: BEARER_PROFILE,
              credential: BEARER_CREDENTIAL,
            }),
          ),
        );
        yield* Deferred.await(saving);
        yield* Queue.offer(changes, new Set());
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
        yield* Deferred.succeed(save, undefined);
        yield* Fiber.join(rename);
        // Another window's newer name, saved before the change above was looked at.
        yield* Ref.update(harness.storedTargets, (targets) =>
          targets.map(() => new BearerConnectionTarget({ ...BEARER_TARGET, label: "Desk" })),
        );
        yield* SubscriptionRef.changes(registry.entries).pipe(
          Stream.filter((entries) => entries.get(id)?.target.label === "Desk"),
          Stream.runHead,
        );
        expect(yield* Ref.get(harness.releasedSessions)).toBe(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("adding a blocked computer again under another name still tries it", () =>
    Effect.gen(function* () {
      let answers = false;
      const id = RELAY_TARGET.environmentId;
      const harness = yield* makeHarness([RELAY_TARGET], [], [], {
        prepareRoute: () =>
          answers
            ? undefined
            : new ConnectionBlockedError({ reason: "authentication", detail: "signed out" }),
      });
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(registry, id, (state) => state.phase === "blocked");
        answers = true;
        yield* registry.register(
          new RelayConnectionRegistration({
            target: new RelayConnectionTarget({ ...RELAY_TARGET, label: "Studio" }),
          }),
        );
        yield* awaitConnectionState(registry, id, (state) => state.phase === "connected");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("persists and starts a newly registered environment", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.register(new RelayConnectionRegistration({ target: RELAY_TARGET }));
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        expect(routesOf(yield* Ref.get(harness.storedTargets), RELAY_TARGET.environmentId)).toEqual(
          [RELAY_TARGET],
        );
        expect(yield* Ref.get(harness.sessions)).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("only a fresh health check for the rejected environment unlocks it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([RELAY_TARGET, SECOND_RELAY_TARGET], [], [], {
        initialDisabled: [RELAY_TARGET.environmentId],
      });
      const descriptor = (environmentId: EnvironmentId): ExecutionEnvironmentDescriptor => ({
        environmentId,
        label: "Server",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "1.0.0",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        capabilities: { repositoryIdentity: true },
      });
      const discovered = (
        value: ExecutionEnvironmentDescriptor,
        checkedAt = "2026-09-15T00:00:00Z",
      ) => {
        const environment = {
          environmentId: value.environmentId,
          label: value.label,
          endpoint: {
            httpBaseUrl: "https://relay.example.test",
            wsBaseUrl: "wss://relay.example.test",
            providerKind: "manual" as const,
          },
          linkedAt: "2026-09-15T00:00:00Z",
        };
        const status: RelayEnvironmentStatusResponse = {
          environmentId: value.environmentId,
          endpoint: environment.endpoint,
          status: "online",
          checkedAt,
          descriptor: value,
        };
        return {
          environment,
          availability: "online" as const,
          status: Option.some(status),
          error: Option.none(),
        };
      };
      const original = discovered(descriptor(RELAY_TARGET.environmentId));
      const discoveryState =
        yield* SubscriptionRef.make<RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState>({
          ...RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
          environments: new Map([[RELAY_TARGET.environmentId, original]]),
        });
      const initial = yield* Deferred.make<void>();
      const unrelated = yield* Deferred.make<void>();
      const replayed = yield* Deferred.make<void>();
      const refreshed = yield* Deferred.make<void>();
      let firstEnvironmentCalls = 0;
      let secondEnvironmentCalls = 0;
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* watchDiscoveredCompatibility().pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, {
            ...registry,
            setCompatibility: (environmentId, error) =>
              registry.setCompatibility(environmentId, error).pipe(
                Effect.andThen(
                  Effect.gen(function* () {
                    if (environmentId === RELAY_TARGET.environmentId) {
                      firstEnvironmentCalls += 1;
                      yield* Deferred.succeed(
                        firstEnvironmentCalls === 1 ? initial : refreshed,
                        undefined,
                      );
                    } else {
                      secondEnvironmentCalls += 1;
                      yield* Deferred.succeed(
                        secondEnvironmentCalls === 1 ? unrelated : replayed,
                        undefined,
                      );
                    }
                  }),
                ),
              ),
          }),
          Effect.provideService(
            RelayEnvironmentDiscovery.RelayEnvironmentDiscovery,
            RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.of({
              state: discoveryState,
              refresh: Effect.void,
              address: () => Effect.succeed(undefined),
            }),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(initial);
        const error = new ConnectionBlockedError({
          reason: "unsupported",
          detail: "Socket discovered a newer protocol.",
        });
        yield* registry.setCompatibility(RELAY_TARGET.environmentId, error);
        yield* SubscriptionRef.update(discoveryState, (state) => ({
          ...state,
          environments: new Map(state.environments).set(
            SECOND_RELAY_TARGET.environmentId,
            discovered(descriptor(SECOND_RELAY_TARGET.environmentId)),
          ),
        }));
        yield* Deferred.await(unrelated);
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(RELAY_TARGET.environmentId)
            ?.unsupportedReason,
        ).toBe(error.message);
        yield* SubscriptionRef.update(discoveryState, (state) => ({
          ...state,
          refreshing: true,
          environments: new Map(),
        }));
        yield* SubscriptionRef.update(discoveryState, (state) => ({
          ...state,
          refreshing: false,
          environments: new Map([
            [RELAY_TARGET.environmentId, discovered(descriptor(RELAY_TARGET.environmentId))],
            [
              SECOND_RELAY_TARGET.environmentId,
              discovered(descriptor(SECOND_RELAY_TARGET.environmentId), "2026-09-15T00:01:00Z"),
            ],
          ]),
        }));
        yield* Deferred.await(replayed);
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(RELAY_TARGET.environmentId)
            ?.unsupportedReason,
        ).toBe(error.message);
        yield* SubscriptionRef.update(discoveryState, (state) => ({
          ...state,
          environments: new Map(state.environments).set(
            RELAY_TARGET.environmentId,
            discovered(descriptor(RELAY_TARGET.environmentId), "2026-09-15T00:02:00Z"),
          ),
        }));
        yield* Deferred.await(refreshed);
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(RELAY_TARGET.environmentId),
        ).toMatchObject({ enabled: false });
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(RELAY_TARGET.environmentId)
            ?.unsupportedReason,
        ).toBeUndefined();
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("discovery leaves direct connections that share an environment id alone", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([TARGET, RELAY_TARGET]);
      const discovered = (environmentId: EnvironmentId) => {
        const endpoint = {
          httpBaseUrl: "https://relay.example.test",
          wsBaseUrl: "wss://relay.example.test",
          providerKind: "manual" as const,
        };
        return {
          environment: {
            environmentId,
            label: "Preview server",
            endpoint,
            linkedAt: "2026-09-25T00:00:00Z",
          },
          availability: "online" as const,
          status: Option.some<RelayEnvironmentStatusResponse>({
            environmentId,
            endpoint,
            status: "online",
            checkedAt: "2026-09-25T00:00:00Z",
            descriptor: {
              environmentId,
              label: "Preview server",
              platform: { os: "darwin", arch: "arm64" },
              serverVersion: "2.0.0",
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
              capabilities: { repositoryIdentity: true },
            },
          }),
          error: Option.none(),
        };
      };
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        const relayChecked = yield* Deferred.make<void>();
        yield* watchDiscoveredCompatibility().pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, {
            ...registry,
            setCompatibility: (environmentId, error) =>
              registry
                .setCompatibility(environmentId, error)
                .pipe(
                  Effect.andThen(
                    environmentId === RELAY_TARGET.environmentId
                      ? Deferred.succeed(relayChecked, undefined)
                      : Effect.void,
                  ),
                ),
          }),
          Effect.provideService(
            RelayEnvironmentDiscovery.RelayEnvironmentDiscovery,
            RelayEnvironmentDiscovery.RelayEnvironmentDiscovery.of({
              state:
                yield* SubscriptionRef.make<RelayEnvironmentDiscovery.RelayEnvironmentDiscoveryState>(
                  {
                    ...RelayEnvironmentDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
                    environments: new Map([
                      [TARGET.environmentId, discovered(TARGET.environmentId)],
                      [RELAY_TARGET.environmentId, discovered(RELAY_TARGET.environmentId)],
                    ]),
                  },
                ),
              refresh: Effect.void,
              address: () => Effect.succeed(undefined),
            }),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(relayChecked);

        const entries = yield* SubscriptionRef.get(registry.entries);
        expect(entries.get(RELAY_TARGET.environmentId)?.unsupportedReason).toBeDefined();
        expect(entries.get(TARGET.environmentId)).toMatchObject({ enabled: true });
        expect(entries.get(TARGET.environmentId)?.unsupportedReason).toBeUndefined();
        expect((yield* registry.state(TARGET.environmentId)).phase).toBe("connected");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect.each([false, true])(
    "a switched-off environment stays off after compatibility clears (learned route: %s)",
    (learned) =>
      Effect.gen(function* () {
        const environmentId = BEARER_TARGET.environmentId;
        const relay = new RelayConnectionTarget({ ...RELAY_TARGET, environmentId });
        const profile = new BearerConnectionProfile({
          ...BEARER_PROFILE,
          learned: true,
          authorization: "t3-connect",
        });
        const harness = yield* makeHarness(
          learned ? [relay, BEARER_TARGET] : [relay],
          learned ? [profile] : [],
          [],
          { initialDisabled: [environmentId] },
        );
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* registry.start;
          const error = new ConnectionBlockedError({
            reason: "unsupported",
            detail: "Use a compatible client.",
          });
          yield* registry.setCompatibility(environmentId, error);
          const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
          expect(entry).toMatchObject({ enabled: false, unsupportedReason: error.message });
          expect(yield* Effect.flip(registry.setEnabled(environmentId, true))).toMatchObject({
            reason: "unsupported",
          });
          expect(yield* Ref.get(harness.sessions)).toHaveLength(0);
          yield* registry.setCompatibility(environmentId, null);
          expect((yield* SubscriptionRef.get(registry.entries)).get(environmentId)?.enabled).toBe(
            false,
          );
          expect(yield* registry.state(environmentId)).toMatchObject({ desired: false });
          expect(yield* Ref.get(harness.storedDisabled)).toEqual(new Set([environmentId]));
          expect(yield* Ref.get(harness.sessions)).toHaveLength(0);
          yield* registry.setEnabled(environmentId, true);
          yield* awaitConnectionState(
            registry,
            environmentId,
            (state) => state.phase === "connected",
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("protocol rejection preserves enablement through recovery and relaunch", () =>
    Effect.gen(function* () {
      const error = new ConnectionBlockedError({
        reason: "unsupported",
        detail: "Use a compatible client.",
      });
      const rejection = yield* Ref.make<ConnectionBlockedError | undefined>(error);
      const harness = yield* makeHarness([RELAY_TARGET], [], [], {
        beforePrepareRoute: () => Ref.get(rejection),
      });
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* SubscriptionRef.changes(registry.entries).pipe(
          Stream.filter(
            (entries) => entries.get(RELAY_TARGET.environmentId)?.unsupportedReason !== undefined,
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        expect(yield* Ref.get(harness.storedDisabled)).toEqual(new Set());
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(RELAY_TARGET.environmentId),
        ).toMatchObject({ enabled: true, unsupportedReason: error.message });
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => !state.desired && state.phase === "available",
        );
        expect(yield* Ref.get(harness.sessions)).toHaveLength(0);

        yield* Ref.set(rejection, undefined);
        yield* registry.setCompatibility(RELAY_TARGET.environmentId, null);
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        expect(yield* Ref.get(harness.sessions)).toHaveLength(1);
        yield* registry.setCompatibility(RELAY_TARGET.environmentId, error);
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => !state.desired && state.phase === "available",
        );
        expect(yield* Ref.get(harness.releasedSessions)).toBe(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const entry = (yield* SubscriptionRef.get(registry.entries)).get(
          RELAY_TARGET.environmentId,
        );
        expect(entry?.enabled).toBe(true);
        expect(entry?.unsupportedReason).toBeUndefined();
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect.each([
    { outcome: "connects after a server update", compatible: true, relayFirst: false },
    { outcome: "connects with a preferred relay route", compatible: true, relayFirst: true },
    { outcome: "blocks again if still incompatible", compatible: false, relayFirst: false },
  ])("retrying an unsupported saved URL $outcome", ({ compatible, relayFirst }) =>
    Effect.gen(function* () {
      const environmentId = BEARER_TARGET.environmentId;
      const error = new ConnectionBlockedError({
        reason: "unsupported",
        detail: "Update the server to use this client.",
        serverUpdateRequired: true,
      });
      const relay = new RelayConnectionTarget({
        environmentId,
        label: "Relay route",
      });
      const attempts = yield* Ref.make(0);
      const retryStarted = yield* Deferred.make<void>();
      const retryResult = yield* Deferred.make<ConnectionBlockedError | undefined>();
      const harness = yield* makeHarness(
        relayFirst ? [relay, BEARER_TARGET] : [BEARER_TARGET],
        [BEARER_PROFILE],
        [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
        {
          beforePrepareRoute: () =>
            Effect.gen(function* () {
              if ((yield* Ref.updateAndGet(attempts, (count) => count + 1)) === 1) return error;
              yield* Deferred.succeed(retryStarted, undefined);
              return yield* Deferred.await(retryResult);
            }),
        },
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        const awaitUnsupported = SubscriptionRef.changes(registry.entries).pipe(
          Stream.filter((entries) => entries.get(environmentId)?.unsupportedReason !== undefined),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* awaitUnsupported;
        expect((yield* Ref.get(harness.storedDisabled)).has(environmentId)).toBe(false);
        expect((yield* SubscriptionRef.get(registry.entries)).get(environmentId)).toMatchObject({
          target: relayFirst ? relay : BEARER_TARGET,
          enabled: true,
          unsupportedReason: error.message,
          serverUpdateRequired: true,
        });
        expect(yield* Ref.get(attempts)).toBe(1);

        yield* registry.setEnabled(environmentId, true);
        yield* Deferred.await(retryStarted);
        const retrying = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
        expect(retrying?.enabled).toBe(true);
        expect(retrying?.unsupportedReason).toBeUndefined();
        expect(retrying?.serverUpdateRequired).toBeUndefined();
        expect((yield* Ref.get(harness.storedDisabled)).has(environmentId)).toBe(false);

        yield* Deferred.succeed(retryResult, compatible ? undefined : error);
        if (compatible) {
          yield* awaitConnectionState(
            registry,
            environmentId,
            (state) => state.phase === "connected",
          );
          expect(yield* Ref.get(harness.sessions)).toHaveLength(1);
        } else {
          yield* awaitUnsupported;
          expect((yield* SubscriptionRef.get(registry.entries)).get(environmentId)).toMatchObject({
            enabled: true,
            unsupportedReason: error.message,
            serverUpdateRequired: true,
          });
          expect((yield* Ref.get(harness.storedDisabled)).has(environmentId)).toBe(false);
          expect(yield* Ref.get(harness.sessions)).toHaveLength(0);
        }
        expect(yield* Ref.get(attempts)).toBe(2);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("switching an environment off disconnects it and persists the flag", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([RELAY_TARGET]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        yield* registry.setEnabled(RELAY_TARGET.environmentId, false);
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "available",
        );

        const entry = (yield* SubscriptionRef.get(registry.entries)).get(
          RELAY_TARGET.environmentId,
        );
        expect(entry?.enabled).toBe(false);
        expect((yield* Ref.get(harness.storedDisabled)).has(RELAY_TARGET.environmentId)).toBe(true);
        expect(hasRoutes(yield* Ref.get(harness.storedTargets), RELAY_TARGET.environmentId)).toBe(
          true,
        );
        expect(yield* Ref.get(harness.releasedSessions)).toBe(1);

        yield* registry.setEnabled(RELAY_TARGET.environmentId, true);
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        expect((yield* Ref.get(harness.storedDisabled)).has(RELAY_TARGET.environmentId)).toBe(
          false,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("re-registering a switched-off environment keeps it off", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([RELAY_TARGET], [], [], {
        initialDisabled: [RELAY_TARGET.environmentId],
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* registry.register(
          new RelayConnectionRegistration({
            target: new RelayConnectionTarget({ ...RELAY_TARGET, label: "Renamed" }),
          }),
        );
        yield* Effect.yieldNow;

        const entry = (yield* SubscriptionRef.get(registry.entries)).get(
          RELAY_TARGET.environmentId,
        );
        expect(entry?.target.label).toBe("Renamed");
        expect(entry?.enabled).toBe(false);
        expect(yield* Ref.get(harness.sessions)).toHaveLength(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("switching an SSH environment off tears down its managed backend", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([SSH_CONNECTION], [SSH_PROFILE]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          SSH_CONNECTION.environmentId,
          (state) => state.phase === "connected",
        );

        yield* registry.setEnabled(SSH_CONNECTION.environmentId, false);
        yield* awaitConnectionState(
          registry,
          SSH_CONNECTION.environmentId,
          (state) => state.phase === "available",
        );

        expect(yield* Ref.get(harness.disconnectedSshTargets)).toEqual([SSH_TARGET]);
        expect(hasRoutes(yield* Ref.get(harness.storedTargets), SSH_CONNECTION.environmentId)).toBe(
          true,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("does not connect a persisted environment that was switched off", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([RELAY_TARGET], [], [], {
        initialDisabled: [RELAY_TARGET.environmentId],
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* Effect.yieldNow;

        const entry = (yield* SubscriptionRef.get(registry.entries)).get(
          RELAY_TARGET.environmentId,
        );
        expect(entry?.enabled).toBe(false);
        expect((yield* registry.state(RELAY_TARGET.environmentId)).phase).toBe("available");
        expect(yield* Ref.get(harness.sessions)).toHaveLength(0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("moves durable streams to a replacement supervisor", () =>
    Effect.gen(function* () {
      const replacement = new BearerConnectionTarget({
        ...BEARER_TARGET,
        label: "Replacement environment",
      });
      const harness = yield* makeHarness(
        [BEARER_TARGET],
        [BEARER_PROFILE],
        [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
      );

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const firstObserved = yield* Deferred.make<void>();
        const secondObserved = yield* Deferred.make<void>();
        const labels = yield* Ref.make<ReadonlyArray<string>>([]);
        const released = yield* Ref.make<ReadonlyArray<string>>([]);
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          BEARER_TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        const subscription = yield* Effect.forkChild(
          registry
            .followStream(
              BEARER_TARGET.environmentId,
              Stream.unwrap(
                EnvironmentSupervisor.EnvironmentSupervisor.pipe(
                  Effect.map((supervisor) =>
                    Stream.concat(Stream.succeed(supervisor.target.label), Stream.never).pipe(
                      Stream.ensuring(
                        Ref.update(released, (current) => [...current, supervisor.target.label]),
                      ),
                    ),
                  ),
                ),
              ),
            )
            .pipe(
              Stream.tap((label) =>
                Ref.updateAndGet(labels, (current) => [...current, label]).pipe(
                  Effect.flatMap((current) =>
                    current.length === 1
                      ? Deferred.succeed(firstObserved, undefined)
                      : Deferred.succeed(secondObserved, undefined),
                  ),
                ),
              ),
              Stream.runDrain,
            ),
        );

        yield* Deferred.await(firstObserved).pipe(Effect.timeout("1 second"));
        yield* registry.register(
          new BearerConnectionRegistration({
            target: replacement,
            profile: BEARER_PROFILE,
            credential: new BearerConnectionCredential({ token: "replacement" }),
          }),
        );
        yield* Deferred.await(secondObserved).pipe(Effect.timeout("1 second"));
        expect(yield* Ref.get(released)).toEqual([BEARER_TARGET.label]);
        yield* Fiber.interrupt(subscription);

        expect(Exit.hasInterrupts(yield* Fiber.await(subscription))).toBe(true);
        expect(yield* Ref.get(released)).toEqual([BEARER_TARGET.label, replacement.label]);
        expect(yield* Ref.get(labels)).toEqual([BEARER_TARGET.label, replacement.label]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "keeps a live RPC subscription across re-pairing when the old client interrupts it",
    () =>
      Effect.gen(function* () {
        const method = WsRpcGroup.requests.get(WS_METHODS.harnessDefaultsSubscribe);
        if (method?._tag !== WS_METHODS.harnessDefaultsSubscribe) throw new Error("Missing RPC");
        const group = RpcGroup.make(method);
        const initial = { harnesses: {} };
        const replacement = { harnesses: { codex: { model: "updated" } } };
        const harness = yield* makeHarness(
          [BEARER_TARGET],
          [BEARER_PROFILE],
          [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
          {
            // The real RPC client's scope finalizer interrupts outstanding stream requests.
            makeClient: (prepared) =>
              Effect.gen(function* () {
                const snapshot =
                  prepared.httpAuthorization?._tag === "Bearer" &&
                  prepared.httpAuthorization.token === BEARER_CREDENTIAL.token
                    ? initial
                    : replacement;
                const rpc = yield* RpcClient.makeNoSerialization(group, {
                  onFromClient: ({ message }): Effect.Effect<void> =>
                    message._tag === "Request"
                      ? rpc.write({
                          _tag: "Chunk",
                          clientId: 0,
                          requestId: message.id,
                          values: [snapshot],
                        })
                      : Effect.void,
                });
                return rpc.client;
              }),
          },
        );

        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* registry.start;
          const observed = yield* Deferred.make<void>();
          const subscription = yield* registry
            .followStream(
              BEARER_TARGET.environmentId,
              subscribe(WS_METHODS.harnessDefaultsSubscribe, {}),
            )
            .pipe(
              Stream.tap(() => Deferred.succeed(observed, undefined)),
              Stream.take(2),
              Stream.runCollect,
              Effect.forkChild,
            );
          yield* Deferred.await(observed);
          yield* registry.register(
            new BearerConnectionRegistration({
              target: BEARER_TARGET,
              profile: BEARER_PROFILE,
              credential: new BearerConnectionCredential({ token: "replacement-token" }),
            }),
          );
          expect(yield* Fiber.await(subscription)).toEqual(Exit.succeed([initial, replacement]));
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("moves prepared credential observers when re-pairing an unchanged environment", () =>
    Effect.gen(function* () {
      const replacementCredential = new BearerConnectionCredential({ token: "replacement-token" });
      const harness = yield* makeHarness(
        [BEARER_TARGET],
        [BEARER_PROFILE],
        [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
      );

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const initialObserved = yield* Deferred.make<void>();
        const replacementObserved = yield* Deferred.make<void>();
        const tokens = yield* Ref.make<ReadonlyArray<string>>([]);
        const followedSupervisors = yield* Ref.make(0);
        yield* registry.start;

        const subscription = yield* Effect.forkChild(
          registry
            .followStream(
              BEARER_TARGET.environmentId,
              Stream.unwrap(
                Effect.gen(function* () {
                  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
                  yield* Ref.update(followedSupervisors, (count) => count + 1);
                  return SubscriptionRef.changes(supervisor.prepared);
                }),
              ),
            )
            .pipe(
              Stream.filterMap((prepared) =>
                Option.isSome(prepared) && prepared.value.httpAuthorization?._tag === "Bearer"
                  ? Result.succeed(prepared.value.httpAuthorization.token)
                  : Result.failVoid,
              ),
              Stream.changes,
              Stream.runForEach((token) =>
                Effect.gen(function* () {
                  yield* Ref.update(tokens, (current) => [...current, token]);
                  yield* Deferred.succeed(
                    token === replacementCredential.token ? replacementObserved : initialObserved,
                    undefined,
                  );
                }),
              ),
            ),
        );

        yield* Deferred.await(initialObserved);
        // Another saved environment comes and goes beside it. (A T3 Connect one would need a
        // key under rule K.)
        const other = new BearerConnectionTarget({
          environmentId: EnvironmentId.make("environment-bearer-other"),
          label: "Other bearer environment",
          connectionId: "bearer-other",
        });
        yield* registry.register(
          new BearerConnectionRegistration({
            target: other,
            profile: new BearerConnectionProfile({
              ...BEARER_PROFILE,
              connectionId: other.connectionId,
              environmentId: other.environmentId,
            }),
            credential: BEARER_CREDENTIAL,
          }),
        );
        yield* awaitConnectionState(
          registry,
          other.environmentId,
          (state) => state.phase === "connected",
        );
        yield* registry.register(
          new BearerConnectionRegistration({
            target: new BearerConnectionTarget({ ...BEARER_TARGET }),
            profile: new BearerConnectionProfile({ ...BEARER_PROFILE }),
            credential: replacementCredential,
          }),
        );
        yield* Deferred.await(replacementObserved);
        yield* Fiber.interrupt(subscription);

        expect(yield* Ref.get(tokens)).toEqual([
          BEARER_CREDENTIAL.token,
          replacementCredential.token,
        ]);
        expect(yield* Ref.get(followedSupervisors)).toBe(2);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a send waiting on a connection that re-pairing replaced fails at once", () =>
    Effect.gen(function* () {
      const dialing = yield* Deferred.make<void>();
      const harness = yield* makeHarness(
        [BEARER_TARGET],
        [BEARER_PROFILE],
        [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
        // The first dial never answers, as over a network that swallows packets.
        {
          beforePrepareRoute: () =>
            Deferred.succeed(dialing, undefined).pipe(
              Effect.flatMap((first) => (first ? Effect.never : Effect.undefined)),
            ),
        },
      );

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* Deferred.await(dialing);
        const send = yield* registry
          .run(BEARER_TARGET.environmentId, awaitSendSession())
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* registry.register(
          new BearerConnectionRegistration({
            target: BEARER_TARGET,
            profile: BEARER_PROFILE,
            credential: new BearerConnectionCredential({ token: "replacement-token" }),
          }),
        );
        yield* TestClock.adjust("1 second");
        expect(send.pollUnsafe()).toMatchObject({
          _tag: "Success",
          value: { _tag: "EnvironmentRpcUnavailableError" },
        });
        // Its sender tries again and gets the new connection.
        yield* awaitConnectionState(
          registry,
          BEARER_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        yield* registry.run(BEARER_TARGET.environmentId, awaitSendSession());
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("ignores retry signals for environments that are no longer registered", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.retryNow(EnvironmentId.make("removed-environment"));
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("removes all relay-owned data without touching non-cloud connections", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(
        [RELAY_TARGET, SECOND_RELAY_TARGET, BEARER_TARGET],
        [BEARER_PROFILE],
        [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
      );

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.removeRelayEnvironments();

        const targets = yield* Ref.get(harness.storedTargets);
        expect(hasRoutes(targets, RELAY_TARGET.environmentId)).toBe(false);
        expect(hasRoutes(targets, SECOND_RELAY_TARGET.environmentId)).toBe(false);
        expect(routesOf(targets, BEARER_TARGET.environmentId)).toEqual([BEARER_TARGET]);
        expect(yield* Ref.get(harness.cacheClears)).toEqual(
          expect.arrayContaining([RELAY_TARGET.environmentId, SECOND_RELAY_TARGET.environmentId]),
        );
        expect(yield* Ref.get(harness.ownedDataClears)).toEqual(
          expect.arrayContaining([RELAY_TARGET.environmentId, SECOND_RELAY_TARGET.environmentId]),
        );
        expect(
          (yield* SubscriptionRef.get(registry.entries)).has(BEARER_TARGET.environmentId),
        ).toBe(true);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("signing out of T3 Connect forgets the keys of the computers it removes", () =>
    Effect.gen(function* () {
      // Bug covered: a server whose identity was reset on purpose stays refused for good,
      // because nothing a user can do drops the key remembered on first use.
      const { trust } = memoryTrust();
      const key = (fill: number) => new Uint8Array(32).fill(fill);
      const remembered = (id: EnvironmentId) => Effect.promise(() => trust.readServerKey(id));
      const ids = [
        RELAY_TARGET.environmentId,
        SECOND_RELAY_TARGET.environmentId,
        BEARER_TARGET.environmentId,
      ];
      for (const [index, id] of ids.entries()) {
        yield* Effect.promise(() => trust.rememberServerKey(id, key(index + 1), "2026-12-03"));
      }
      // A choice to connect without encryption was made on the T3 Connect route, and leaves with it.
      yield* Effect.promise(() =>
        trust.setPlaintextChoice(RELAY_TARGET.environmentId, {
          v: 1,
          hostPort: "tunnel.example.test:443",
          chosenAt: "2026-12-03",
        }),
      );
      // The first has a saved address as well: only its T3 Connect route goes.
      const saved = new BearerConnectionTarget({
        environmentId: RELAY_TARGET.environmentId,
        label: RELAY_TARGET.label,
        connectionId: "bearer:saved",
      });
      const harness = yield* makeHarness(
        [saved, RELAY_TARGET, SECOND_RELAY_TARGET, BEARER_TARGET],
        [
          new BearerConnectionProfile({
            connectionId: saved.connectionId,
            environmentId: saved.environmentId,
            label: saved.label,
            httpBaseUrl: "http://192.168.1.10:3773/",
            wsBaseUrl: "ws://192.168.1.10:3773/",
          }),
          BEARER_PROFILE,
        ],
        [
          [saved.connectionId, BEARER_CREDENTIAL],
          [BEARER_TARGET.connectionId, BEARER_CREDENTIAL],
        ],
      );
      const layerE2e = E2eClient.layer(
        {
          trust,
          primitives: undefined,
          enrolledAt: () => "2026-12-03",
          openSocket: () => {
            throw new Error("No socket opens in this test.");
          },
          client: { surface: "web", appVersion: "test" },
        },
        globalThis.fetch,
      );

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.removeRelayEnvironments();
        const targets = yield* Ref.get(harness.storedTargets);
        expect(routesOf(targets, RELAY_TARGET.environmentId)).toEqual([saved]);
        // The computer that stays saved keeps its key; the one that left forgets it.
        expect(yield* remembered(RELAY_TARGET.environmentId)).toEqual(key(1));
        expect(yield* remembered(SECOND_RELAY_TARGET.environmentId)).toBeUndefined();
        expect(
          yield* Effect.promise(() => trust.readPlaintextChoice(RELAY_TARGET.environmentId)),
        ).toBeUndefined();
        // An environment that was never on T3 Connect keeps what it has.
        expect(yield* remembered(BEARER_TARGET.environmentId)).toEqual(key(3));
      }).pipe(Effect.provide(Layer.provide(harness.layer, layerE2e)), Effect.scoped);
    }),
  );

  it.effect("only the user's own Remove forgets a computer's E2E pin", () =>
    Effect.gen(function* () {
      // Bug covered: a computer that was reset, removed and paired again was refused for good,
      // because removal kept the pin from its old enrollment. Dropping the pin on every removal
      // is worse: the cloud coordinators remove whatever a connected server's status names, so
      // a tampered status could drop the Mac's pin and a relay could then swap its key on re-add.
      const { trust } = memoryTrust();
      const seedPin = (id: EnvironmentId) =>
        Effect.promise(async () => {
          const server = generateKeyPair(fakeMacPrimitives);
          const staged = await trust.prepareEnrollment(id, () =>
            generateKeyPair(fakeMacPrimitives),
          );
          await staged.commit({
            v: 1,
            publicKey: server.publicKey,
            enrolledAt: "2026-12-03",
            deviceId: "device",
          });
          staged.key.privateKey.fill(0);
          server.privateKey.fill(0);
          return server.publicKey;
        });
      const pinned = (id: EnvironmentId) =>
        Effect.promise(() => trust.readPin(id)).pipe(Effect.map((pin) => pin?.publicKey));
      // The key adding or reaching the computer again is checked against.
      const held = (id: EnvironmentId) =>
        Effect.promise(() => trust.readAdditionKey(id)).pipe(Effect.map((key) => key?.publicKey));
      const userRemoved = BEARER_TARGET.environmentId;
      const cloudForgotten = RELAY_TARGET.environmentId;
      const signedOut = SECOND_RELAY_TARGET.environmentId;
      const stillSaved = SECOND_TARGET.environmentId;
      const userRemovedKey = yield* seedPin(userRemoved);
      const cloudForgottenKey = yield* seedPin(cloudForgotten);
      const signedOutKey = yield* seedPin(signedOut);
      const stillSavedKey = yield* seedPin(stillSaved);
      yield* Effect.promise(() =>
        trust.rememberServerKey(userRemoved, userRemovedKey, "2026-12-03"),
      );
      const harness = yield* makeHarness(
        [BEARER_TARGET, RELAY_TARGET, SECOND_RELAY_TARGET, SECOND_TARGET],
        [BEARER_PROFILE],
        [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
      );
      const layerE2e = E2eClient.layer(
        {
          trust,
          primitives: undefined,
          enrolledAt: () => "2026-12-03",
          openSocket: () => {
            throw new Error("No socket opens in this test.");
          },
          client: { surface: "mobile", appVersion: "test" },
        },
        globalThis.fetch,
      );

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        expect(yield* held(userRemoved)).toEqual(userRemovedKey);

        // What a status that names an idle machine leads to.
        yield* registry.remove(cloudForgotten);
        // Signing out of T3 Connect removes a computer reached only through it.
        yield* registry.removeRelayEnvironments();
        const targets = yield* Ref.get(harness.storedTargets);
        expect(hasRoutes(targets, cloudForgotten)).toBe(false);
        expect(hasRoutes(targets, signedOut)).toBe(false);
        // Re-adding either is still checked against its enrolled key: a swapped one is refused.
        expect(yield* pinned(cloudForgotten)).toEqual(cloudForgottenKey);
        expect(yield* held(cloudForgotten)).toEqual(cloudForgottenKey);
        expect(yield* pinned(signedOut)).toEqual(signedOutKey);
        expect(yield* held(signedOut)).toEqual(signedOutKey);

        // The user's own Remove: pairing it again starts from nothing this device holds.
        yield* registry.remove(userRemoved, { forgetPin: true });
        expect(yield* pinned(userRemoved)).toBeUndefined();
        expect(yield* Effect.promise(() => trust.readServerKey(userRemoved))).toBeUndefined();
        expect(yield* held(userRemoved)).toBeUndefined();
        // A computer that stays saved keeps its pin, so a changed key there is still refused.
        expect(yield* pinned(stillSaved)).toEqual(stillSavedKey);
        expect(yield* held(stillSaved)).toEqual(stillSavedKey);
      }).pipe(Effect.provide(Layer.provide(harness.layer, layerE2e)), Effect.scoped);
    }),
  );

  it.effect("the choice to connect without encryption is the user's, stored and taken back", () =>
    Effect.gen(function* () {
      // Bug covered: an environment that connects encrypted has no way on when that
      // connection cannot be made, or gets one nobody chose. The choice is a command, kept
      // for the address the environment was last reached at.
      const id = RELAY_TARGET.environmentId;
      const { trust } = memoryTrust();
      let storeBroken = false;
      const harness = yield* makeHarness([RELAY_TARGET]);
      const layerE2e = E2eClient.layer(
        {
          trust: {
            ...trust,
            setPlaintextChoice: (environmentId, choice) =>
              storeBroken
                ? Promise.reject(new Error("The store is unavailable."))
                : trust.setPlaintextChoice(environmentId, choice),
          },
          primitives: undefined,
          enrolledAt: () => "2026-12-03",
          openSocket: () => {
            throw new Error("No socket opens in this test.");
          },
          client: { surface: "web", appVersion: "test" },
        },
        globalThis.fetch,
      );
      const stored = Effect.promise(() => trust.readPlaintextChoice(id));

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const { sessionMode } = yield* E2eClient.E2eClient;
        // Nothing was reached, so nothing was offered: there is no address to choose it for.
        yield* registry.connectWithoutEncryption(id);
        expect(yield* stored).toBeUndefined();

        sessionMode.reached(id, "https://tunnel.example.test");
        yield* registry.connectWithoutEncryption(id);
        expect(yield* stored).toMatchObject({ v: 1, hostPort: "tunnel.example.test:443" });
        expect(sessionMode.chosen(id)).toBeUndefined();

        yield* registry.stopConnectingWithoutEncryption(id);
        expect(yield* stored).toBeUndefined();

        // A store that cannot keep the choice does not put it out of reach: it holds for
        // this run, and is taken back the same way.
        storeBroken = true;
        yield* registry.connectWithoutEncryption(id);
        expect(yield* stored).toBeUndefined();
        expect(sessionMode.chosen(id)).toBe("tunnel.example.test:443");
        yield* registry.stopConnectingWithoutEncryption(id);
        expect(sessionMode.chosen(id)).toBeUndefined();
      }).pipe(Effect.provide(Layer.provideMerge(harness.layer, layerE2e)), Effect.scoped);
    }),
  );

  describe("a choice to connect without encryption crossing an encrypted connection", () => {
    // Bug covered (review 4, F4): the write of a choice finishing after an encrypted
    // connection took choices back put the choice back on disk, or erased this run's
    // "taken back" while the store's delete was failing.
    const crossing = (deleteBroken: boolean) =>
      Effect.gen(function* () {
        const id = RELAY_TARGET.environmentId;
        const { trust } = memoryTrust();
        yield* Effect.promise(() =>
          trust.setPlaintextChoice(id, {
            v: 1,
            hostPort: "old-tunnel.example.test:443",
            chosenAt: "2026-12-01",
          }),
        );
        const writeStarted = Promise.withResolvers<void>();
        const writeMayFinish = Promise.withResolvers<void>();
        const harness = yield* makeHarness([RELAY_TARGET]);
        const layerE2e = E2eClient.layer(
          {
            trust: {
              ...trust,
              setPlaintextChoice: async (environmentId, choice) => {
                writeStarted.resolve();
                await writeMayFinish.promise;
                await trust.setPlaintextChoice(environmentId, choice);
              },
              clearPlaintextChoice: (environmentId) =>
                deleteBroken
                  ? Promise.reject(new Error("The store is unavailable."))
                  : trust.clearPlaintextChoice(environmentId),
            },
            primitives: undefined,
            enrolledAt: () => "2026-12-03",
            openSocket: () => {
              throw new Error("No socket opens in this test.");
            },
            client: { surface: "web", appVersion: "test" },
          },
          globalThis.fetch,
        );
        return yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const service = yield* E2eClient.E2eClient;
          service.sessionMode.reached(id, "https://tunnel.example.test");
          const choosing = yield* registry
            .connectWithoutEncryption(id)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Effect.promise(() => writeStarted.promise);
          // An encrypted connection opens while the choice is being written.
          const takingBack = yield* E2eClient.clearPlaintextChoice(service, id).pipe(
            Effect.ignore,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Effect.yieldNow;
          writeMayFinish.resolve();
          yield* Fiber.join(choosing);
          yield* Fiber.join(takingBack);
          return {
            stored: yield* Effect.promise(() => trust.readPlaintextChoice(id)),
            cleared: service.sessionMode.cleared(id),
          };
        }).pipe(Effect.provide(Layer.provideMerge(harness.layer, layerE2e)), Effect.scoped);
      });

    it.effect("a write finishing after the take-back does not bring the choice back", () =>
      Effect.gen(function* () {
        const { stored } = yield* crossing(false);
        expect(stored).toBeUndefined();
      }),
    );

    it.effect("a write finishing while the delete fails keeps the choice taken back", () =>
      Effect.gen(function* () {
        const { stored, cleared } = yield* crossing(true);
        // The store kept a copy it could not delete; this run still counts it as taken back.
        expect(stored).toBeDefined();
        expect(cleared).toBe(true);
      }),
    );
  });

  it.effect("keeps the runtime registered when durable removal fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([RELAY_TARGET], [], [], {
        beforeRegistrationRemove: () =>
          Effect.fail(
            new Persistence.ConnectionPersistenceError({
              operation: "remove-connection",
              message: "Storage is unavailable.",
            }),
          ),
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          RELAY_TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        const error = yield* Effect.flip(registry.removeRelayEnvironments());

        expect(error._tag).toBe("ConnectionPersistenceError");
        expect(yield* Ref.get(harness.releasedSessions)).toBe(0);
        expect((yield* SubscriptionRef.get(registry.entries)).has(RELAY_TARGET.environmentId)).toBe(
          true,
        );
        expect(hasRoutes(yield* Ref.get(harness.storedTargets), RELAY_TARGET.environmentId)).toBe(
          true,
        );
        expect(yield* Ref.get(harness.cacheClears)).toEqual([]);
        expect(yield* Ref.get(harness.ownedDataClears)).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a replaced platform bearer wakes a supervisor blocked on the old one", () =>
    Effect.gen(function* () {
      let storedCredentials: Ref.Ref<Map<string, ConnectionCredential>> | undefined;
      const harness = yield* makeHarness([], [], [], {
        // Authentication fails while the old bearer is stored, as the server
        // would answer once that session was revoked.
        beforePrepareRoute: (target) =>
          target._tag !== "BearerConnectionTarget" || storedCredentials === undefined
            ? Effect.succeed(undefined)
            : Ref.get(storedCredentials).pipe(
                Effect.map((current) =>
                  current.get(target.connectionId)?.token === "old-bearer"
                    ? new ConnectionBlockedError({ reason: "authentication", detail: "revoked" })
                    : undefined,
                ),
              ),
      });
      storedCredentials = harness.storedCredentials;

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const registration = (token: string) =>
          new BearerConnectionRegistration({
            target: BEARER_TARGET,
            profile: BEARER_PROFILE,
            credential: new BearerConnectionCredential({ token }),
          });
        yield* registry.reconcilePlatform([registration("old-bearer")]);
        yield* awaitConnectionState(
          registry,
          BEARER_TARGET.environmentId,
          (state) => state.phase === "blocked",
        );

        yield* registry.reconcilePlatform([registration("new-bearer")]);

        yield* awaitConnectionState(
          registry,
          BEARER_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  // The desktop rotates the bootstrap token, so the renderer exchanges it again
  // and the server revokes the old bearer while the socket stays open. HTTP
  // reads such as the session's scopes must move to the new bearer (#13324).
  it.effect("a replaced platform bearer reaches a connected session's HTTP requests", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const registration = (token: string) =>
          new BearerConnectionRegistration({
            target: BEARER_TARGET,
            profile: BEARER_PROFILE,
            credential: new BearerConnectionCredential({ token }),
          });
        const preparedToken = registry.run(
          BEARER_TARGET.environmentId,
          EnvironmentSupervisor.EnvironmentSupervisor.pipe(
            Effect.flatMap((supervisor) => SubscriptionRef.get(supervisor.prepared)),
            Effect.map((prepared) =>
              Option.isSome(prepared) && prepared.value.httpAuthorization?._tag === "Bearer"
                ? prepared.value.httpAuthorization.token
                : null,
            ),
          ),
        );
        yield* registry.reconcilePlatform([registration("old-bearer")]);
        yield* awaitConnectionState(
          registry,
          BEARER_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        expect(yield* preparedToken).toBe("old-bearer");

        yield* registry.reconcilePlatform([registration("new-bearer")]);

        expect(yield* preparedToken).toBe("new-bearer");
        expect(yield* Ref.get(harness.sessions)).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a bearer replaced while an attempt is in flight retries with the new one", () =>
    Effect.gen(function* () {
      const attemptStarted = yield* Deferred.make<void>();
      const releaseFirstAttempt = yield* Deferred.make<void>();
      const attempts = yield* Ref.make(0);
      const harness = yield* makeHarness([], [], [], {
        // The first attempt read the old bearer; it stalls, then fails
        // authentication after the bearer has already been replaced.
        beforePrepareRoute: (target) =>
          target._tag !== "BearerConnectionTarget"
            ? Effect.succeed(undefined)
            : Ref.updateAndGet(attempts, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count === 1
                    ? Deferred.succeed(attemptStarted, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseFirstAttempt)),
                        Effect.as(
                          new ConnectionBlockedError({
                            reason: "authentication",
                            detail: "revoked",
                          }),
                        ),
                      )
                    : Effect.succeed(undefined),
                ),
              ),
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const registration = (token: string) =>
          new BearerConnectionRegistration({
            target: BEARER_TARGET,
            profile: BEARER_PROFILE,
            credential: new BearerConnectionCredential({ token }),
          });
        yield* registry.reconcilePlatform([registration("old-bearer")]);
        yield* Deferred.await(attemptStarted).pipe(Effect.timeout("1 second"));

        // A live state subscription, as the UI holds, keeps the runtime in place
        // so the stalled attempt's failure lands on the same supervisor.
        yield* registry
          .stateChanges(BEARER_TARGET.environmentId)
          .pipe(Stream.runDrain, Effect.forkScoped({ startImmediately: true }));
        yield* Effect.yieldNow;
        yield* registry.reconcilePlatform([registration("new-bearer")]);
        yield* Deferred.succeed(releaseFirstAttempt, undefined);

        yield* awaitConnectionState(
          registry,
          BEARER_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        expect(yield* Ref.get(attempts)).toBeGreaterThanOrEqual(2);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("starts a newly paired bearer environment without re-reading its profile", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.register(
          new BearerConnectionRegistration({
            target: BEARER_TARGET,
            profile: BEARER_PROFILE,
            credential: BEARER_CREDENTIAL,
          }),
        );
        yield* awaitConnectionState(
          registry,
          BEARER_TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        expect(yield* Ref.get(harness.profileReadCount)).toBe(0);
        expect(
          Option.getOrThrow(
            (yield* SubscriptionRef.get(registry.entries)).get(BEARER_TARGET.environmentId)
              ?.profile ?? Option.none(),
          ),
        ).toEqual(BEARER_PROFILE);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("installs the primary while a removed secondary is still shutting down", () =>
    Effect.gen(function* () {
      const closing = yield* Deferred.make<void>();
      const finishClosing = yield* Deferred.make<void>();
      const harness = yield* makeHarness([], [], [], {
        beforeSessionRelease: (id) =>
          id === BEARER_TARGET.environmentId
            ? Deferred.succeed(closing, undefined).pipe(
                Effect.andThen(Deferred.await(finishClosing)),
              )
            : Effect.void,
      });
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.reconcilePlatform([
          new BearerConnectionRegistration({
            target: BEARER_TARGET,
            profile: BEARER_PROFILE,
            credential: BEARER_CREDENTIAL,
          }),
        ]);
        yield* awaitConnectionState(
          registry,
          BEARER_TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        const reconciliation = yield* registry
          .reconcilePlatform([new PrimaryConnectionRegistration({ target: TARGET })])
          .pipe(Effect.forkChild);
        yield* Deferred.await(closing);
        yield* Effect.yieldNow;
        const primary = (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId);
        // Release teardown even if the assertion fails.
        yield* Deferred.succeed(finishClosing, undefined);
        yield* Fiber.join(reconciliation);
        expect(primary?.target).toEqual(TARGET);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("connects the primary while a saved machine never answers", () =>
    Effect.gen(function* () {
      const attempting = yield* Deferred.make<void>();
      const harness = yield* makeHarness(
        [BEARER_TARGET],
        [BEARER_PROFILE],
        [[BEARER_TARGET.connectionId, BEARER_CREDENTIAL]],
        {
          beforePrepareRoute: (target) =>
            target.environmentId === BEARER_TARGET.environmentId
              ? Deferred.succeed(attempting, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed(undefined),
        },
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* Deferred.await(attempting);
        yield* registry.reconcilePlatform([new PrimaryConnectionRegistration({ target: TARGET })]);
        const state = yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        expect(state.phase).toBe("connected");
        expect((yield* registry.state(BEARER_TARGET.environmentId)).phase).toBe("connecting");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("connects the primary at once when its server is found after failed tries", () =>
    Effect.gen(function* () {
      const starting = yield* Ref.make(true);
      const harness = yield* makeHarness([], [], [], {
        beforePrepareRoute: () =>
          Effect.map(Ref.get(starting), (down) =>
            down
              ? new ConnectionTransientError({
                  reason: "remote-unavailable",
                  detail: "The server is still starting.",
                })
              : undefined,
          ),
      });
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const failing = (state: SupervisorConnectionState) => state.phase === "backoff";
        // Shown from its saved chats before the server answers.
        yield* registry.reconcilePlatform([new PrimaryConnectionRegistration({ target: TARGET })]);
        yield* awaitConnectionState(registry, TARGET.environmentId, failing);

        yield* Ref.set(starting, false);
        yield* registry.reconcilePlatform([
          new PrimaryConnectionRegistration({
            target: new PrimaryConnectionTarget({ ...TARGET }),
          }),
        ]);
        // Far less than the wait before the next scheduled try.
        for (let step = 0; step < 10; step += 1) yield* TestClock.adjust("10 millis");
        expect((yield* registry.state(TARGET.environmentId)).phase).toBe("connected");
        expect(yield* Ref.get(harness.cacheClears)).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("starts platform environments without persisting or removing them", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.registerPlatform(new PrimaryConnectionRegistration({ target: TARGET }));
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        expect(hasRoutes(yield* Ref.get(harness.storedTargets), TARGET.environmentId)).toBe(false);
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)?.target,
        ).toEqual(TARGET);

        const error = yield* Effect.flip(registry.remove(TARGET.environmentId));
        expect(error._tag).toBe("PlatformEnvironmentRemovalError");
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)?.target,
        ).toEqual(TARGET);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("gives a primary platform registration precedence over persisted registrations", () =>
    Effect.gen(function* () {
      const shadowedTarget = new RelayConnectionTarget({
        environmentId: TARGET.environmentId,
        label: "Shadowed relay environment",
      });
      const harness = yield* makeHarness([shadowedTarget]);
      const permissions = yield* makeGitHubRoutingPermissions({
        read: Effect.succeed([]),
        write: () => Effect.void,
      });
      const shadowedEntry = { target: shadowedTarget, profile: Option.none(), enabled: true };
      yield* permissions.set(shadowedEntry, "read-write");

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.registerPlatform(new PrimaryConnectionRegistration({ target: TARGET }));
        expect(yield* permissions.get(shadowedEntry)).toBe("off");

        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)?.target,
        ).toEqual(TARGET);
        expect(hasRoutes(yield* Ref.get(harness.storedTargets), TARGET.environmentId)).toBe(false);

        yield* registry.register(new RelayConnectionRegistration({ target: shadowedTarget }));

        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)?.target,
        ).toEqual(TARGET);
        expect(hasRoutes(yield* Ref.get(harness.storedTargets), TARGET.environmentId)).toBe(false);
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(GitHubRoutingPermissions, permissions),
        Effect.scoped,
      );
    }),
  );

  it.effect("rechecks platform ownership after waiting for the environment lease", () =>
    Effect.gen(function* () {
      const registrationStarted = yield* Deferred.make<void>();
      const continueRegistration = yield* Deferred.make<void>();
      const shadowedTarget = new RelayConnectionTarget({
        environmentId: TARGET.environmentId,
        label: "Shadowed relay environment",
      });
      const harness = yield* makeHarness([], [], [], {
        beforeRegistrationRegister: () =>
          Deferred.succeed(registrationStarted, undefined).pipe(
            Effect.andThen(Deferred.await(continueRegistration)),
          ),
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const persistedRegistration = yield* registry
          .register(new RelayConnectionRegistration({ target: shadowedTarget }))
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(registrationStarted);

        const platformRegistration = yield* registry
          .registerPlatform(new PrimaryConnectionRegistration({ target: TARGET }))
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.yieldNow;
        const removal = yield* Effect.flip(registry.remove(TARGET.environmentId)).pipe(
          Effect.forkChild({ startImmediately: true }),
        );

        yield* Deferred.succeed(continueRegistration, undefined);
        yield* Fiber.join(persistedRegistration);
        yield* Fiber.join(platformRegistration);
        const error = yield* Fiber.join(removal);

        expect(error._tag).toBe("PlatformEnvironmentRemovalError");
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)?.target,
        ).toEqual(TARGET);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("does not reacquire a runtime while its registration is being removed", () =>
    Effect.gen(function* () {
      const removalStarted = yield* Deferred.make<void>();
      const continueRemoval = yield* Deferred.make<void>();
      const harness = yield* makeHarness([TARGET], [], [], {
        beforeRegistrationRemove: () =>
          Deferred.succeed(removalStarted, undefined).pipe(
            Effect.andThen(Deferred.await(continueRemoval)),
          ),
      });

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        const removal = yield* Effect.forkChild(registry.remove(TARGET.environmentId));
        yield* Deferred.await(removalStarted);

        const stateLookup = yield* Effect.forkChild(
          Effect.flip(registry.state(TARGET.environmentId)),
        );
        yield* Effect.yieldNow;
        expect(yield* Ref.get(harness.sessions)).toHaveLength(1);

        yield* Deferred.succeed(continueRemoval, undefined);
        yield* Fiber.join(removal);
        const error = yield* Fiber.join(stateLookup);
        expect(error._tag).toBe("EnvironmentNotRegisteredError");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("platform refreshes preserve unsupported state for the same endpoint", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const registration = new PrimaryConnectionRegistration({ target: TARGET });
        yield* registry.registerPlatform(registration);
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        const error = new ConnectionBlockedError({
          reason: "unsupported",
          detail: "Use a compatible client.",
        });
        yield* registry.setCompatibility(TARGET.environmentId, error);
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "available",
        );
        yield* registry.registerPlatform(registration);
        yield* registry.reconcilePlatform([registration]);
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId),
        ).toMatchObject({ enabled: true, unsupportedReason: error.message });
        yield* registry.registerPlatform(
          new PrimaryConnectionRegistration({
            target: new PrimaryConnectionTarget({ ...TARGET, label: "Renamed" }),
          }),
        );
        expect(yield* registry.state(TARGET.environmentId)).toMatchObject({
          desired: false,
          phase: "available",
        });
        expect(yield* Ref.get(harness.sessions)).toHaveLength(1);
        yield* registry.registerPlatform(
          new PrimaryConnectionRegistration({
            target: new PrimaryConnectionTarget({
              ...TARGET,
              httpBaseUrl: "https://changed.example.test",
            }),
          }),
        );
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)
            ?.unsupportedReason,
        ).toBeUndefined();
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps one session per environment across concurrent registrations and retries", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const registration = new PrimaryConnectionRegistration({ target: TARGET });
        yield* Effect.all(
          Array.from({ length: 5 }, () => registry.registerPlatform(registration)),
          { concurrency: "unbounded", discard: true },
        );
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );

        // Platform polls and explicit retries reach a healthy connection at once.
        yield* Effect.all(
          [
            ...Array.from({ length: 5 }, () => registry.registerPlatform(registration)),
            ...Array.from({ length: 5 }, () => registry.retryNow(TARGET.environmentId)),
            registry.reconcilePlatform([registration]),
          ],
          { concurrency: "unbounded", discard: true },
        );
        for (let attempt = 0; attempt < 100; attempt += 1) {
          yield* Effect.yieldNow;
        }

        expect(yield* Ref.get(harness.sessions)).toHaveLength(1);
        expect(yield* Ref.get(harness.releasedSessions)).toBe(0);
        expect(yield* registry.state(TARGET.environmentId)).toMatchObject({
          phase: "connected",
          generation: 1,
        });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("retains a healthy runtime when the platform repeats an identical registration", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([]);
      let failWrites = false;
      const permissions = yield* makeGitHubRoutingPermissions({
        read: Effect.succeed([]),
        write: () =>
          failWrites
            ? Effect.fail(
                new ConnectionTransientError({
                  reason: "remote-unavailable",
                  detail: "Storage unavailable",
                }),
              )
            : Effect.void,
      });
      const entry = { target: TARGET, profile: Option.none(), enabled: true };

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const registration = new PrimaryConnectionRegistration({ target: TARGET });
        yield* registry.registerPlatform(registration);
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        yield* permissions.set(entry, "read-write");

        yield* registry.registerPlatform(registration);

        expect(yield* Ref.get(harness.sessions)).toHaveLength(1);
        expect(yield* permissions.get(entry)).toBe("read-write");

        const changedTarget = new PrimaryConnectionTarget({
          ...TARGET,
          httpBaseUrl: "https://changed.example.test",
        });
        failWrites = true;
        yield* registry.registerPlatform(
          new PrimaryConnectionRegistration({ target: changedTarget }),
        );
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(TARGET.environmentId)?.target,
        ).toEqual(TARGET);
        yield* registry.reconcilePlatform([]);
        expect((yield* SubscriptionRef.get(registry.entries)).has(TARGET.environmentId)).toBe(true);

        failWrites = false;
        yield* registry.registerPlatform(
          new PrimaryConnectionRegistration({ target: changedTarget }),
        );
        expect(yield* permissions.get(entry)).toBe("off");
        yield* registry.registerPlatform(registration);
        expect(yield* permissions.get(entry)).toBe("off");
        yield* permissions.set(entry, "read-write");
        yield* registry.reconcilePlatform([]);
        yield* registry.registerPlatform(registration);
        expect(yield* permissions.get(entry)).toBe("off");
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(GitHubRoutingPermissions, permissions),
        Effect.scoped,
      );
    }),
  );

  it.effect("removes all owned SSH state only on explicit removal", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(
        [SSH_CONNECTION],
        [SSH_PROFILE],
        [
          [
            SSH_CONNECTION.connectionId,
            new BearerConnectionCredential({ token: "temporary-token" }),
          ],
        ],
      );

      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* registry.remove(SSH_CONNECTION.environmentId);

        expect((yield* Ref.get(harness.storedProfiles)).has(SSH_CONNECTION.connectionId)).toBe(
          false,
        );
        expect((yield* Ref.get(harness.storedCredentials)).has(SSH_CONNECTION.connectionId)).toBe(
          false,
        );
        expect((yield* Ref.get(harness.storedRemoteTokens)).has(SSH_CONNECTION.environmentId)).toBe(
          false,
        );
        expect(yield* Ref.get(harness.disconnectedSshTargets)).toEqual([SSH_TARGET]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});

describe("EnvironmentRegistry routes", () => {
  // The relay environment, reachable on the LAN as well.
  const LAN_TARGET = new BearerConnectionTarget({
    environmentId: RELAY_TARGET.environmentId,
    label: RELAY_TARGET.label,
    connectionId: "bearer:lan",
  });
  const LAN_PROFILE = new BearerConnectionProfile({
    connectionId: LAN_TARGET.connectionId,
    environmentId: LAN_TARGET.environmentId,
    label: LAN_TARGET.label,
    httpBaseUrl: "http://192.168.1.10:3773/",
    wsBaseUrl: "ws://192.168.1.10:3773/",
  });
  const lanRegistration = (target = LAN_TARGET, profile = LAN_PROFILE) =>
    new BearerConnectionRegistration({ target, profile, credential: BEARER_CREDENTIAL });

  it.effect("adds a paired LAN route ahead of T3 Connect instead of replacing it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([RELAY_TARGET]);
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.register(lanRegistration());

        expect(routesOf(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toEqual([
          LAN_TARGET,
          RELAY_TARGET,
        ]);
        const entry = (yield* SubscriptionRef.get(registry.entries)).get(LAN_TARGET.environmentId);
        expect(entry?.target).toEqual(LAN_TARGET);
        expect(entry?.alternateRoutes?.map((route) => route.target)).toEqual([RELAY_TARGET]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("renews the existing route in place and reconnects with its cache intact", () =>
    Effect.gen(function* () {
      const id = LAN_TARGET.environmentId;
      const fresh = new BearerConnectionCredential({ token: "test-renewed" });
      let credentials: Ref.Ref<Map<string, ConnectionCredential>> | undefined;
      const harness = yield* makeHarness(
        [LAN_TARGET, RELAY_TARGET],
        [LAN_PROFILE],
        [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
        {
          beforePrepareRoute: (target) =>
            credentials && target._tag === "BearerConnectionTarget"
              ? Ref.get(credentials).pipe(
                  Effect.map((stored) =>
                    stored.get(target.connectionId)?.token === fresh.token
                      ? undefined
                      : new ConnectionBlockedError({
                          reason: "authentication",
                          detail: "Expired",
                          pairingExpired: true,
                        }),
                  ),
                )
              : Effect.succeed(
                  new ConnectionBlockedError({ reason: "configuration", detail: "Unavailable" }),
                ),
        },
      );
      credentials = harness.storedCredentials;
      yield* Ref.update(harness.shellCache, (cached) => new Map(cached).set(id, CACHED_SNAPSHOT));
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* awaitConnectionState(registry, id, (state) => state.phase === "blocked");
        const entry = (yield* SubscriptionRef.get(registry.entries)).get(id)!;
        // Older entries can have a different connection id from a fresh pairing to the same URL.
        const connectionId = "replacement-id";
        const registration = new BearerConnectionRegistration({
          target: new BearerConnectionTarget({ ...LAN_TARGET, connectionId }),
          profile: new BearerConnectionProfile({ ...LAN_PROFILE, connectionId }),
          credential: fresh,
        });
        expect(yield* registry.register(registration, entry)).toBe(true);
        yield* awaitConnectionState(registry, id, (state) => state.phase === "connected");
        expect((yield* Ref.get(harness.storedCredentials)).get(LAN_TARGET.connectionId)).toEqual(
          fresh,
        );
        expect(routesOf(yield* Ref.get(harness.storedTargets), id)).toEqual([
          LAN_TARGET,
          RELAY_TARGET,
        ]);
        expect((yield* Ref.get(harness.shellCache)).get(id)).toEqual(CACHED_SNAPSHOT);
        expect(yield* Ref.get(harness.cacheClears)).toEqual([]);
        expect(yield* Ref.get(harness.ownedDataClears)).toEqual([]);
        const renewedEntry = (yield* SubscriptionRef.get(registry.entries)).get(id)!;
        yield* registry.setEnabled(id, false);
        expect(yield* registry.register(lanRegistration(), renewedEntry)).toBe(false);
        expect((yield* Ref.get(harness.storedCredentials)).get(LAN_TARGET.connectionId)).toEqual(
          fresh,
        );
        yield* registry.remove(id);
        expect(yield* registry.register(registration, renewedEntry)).toBe(false);
        expect((yield* SubscriptionRef.get(registry.entries)).has(id)).toBe(false);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("re-pairing the same address replaces that route rather than adding another", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(
        [LAN_TARGET, RELAY_TARGET],
        [LAN_PROFILE],
        [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const repaired = new BearerConnectionTarget({
          ...LAN_TARGET,
          connectionId: "bearer:lan-again",
        });
        yield* registry.register(
          lanRegistration(
            repaired,
            new BearerConnectionProfile({ ...LAN_PROFILE, connectionId: repaired.connectionId }),
          ),
        );

        expect(routesOf(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toEqual([
          repaired,
          RELAY_TARGET,
        ]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("a newly paired SSH host for the same machine goes ahead of the saved host", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([SSH_CONNECTION], [SSH_PROFILE]);
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const other = new SshConnectionTarget({
          ...SSH_CONNECTION,
          connectionId: "ssh-connection-other-host",
        });
        yield* registry.register(
          new SshConnectionRegistration({
            target: other,
            profile: new SshConnectionProfile({
              ...SSH_PROFILE,
              connectionId: other.connectionId,
              target: { ...SSH_TARGET, alias: "other", hostname: "other.example.test" },
            }),
          }),
        );

        expect(
          routesOf(yield* Ref.get(harness.storedTargets), SSH_CONNECTION.environmentId),
        ).toEqual([other, SSH_CONNECTION]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("re-pairing at another loopback address prefers the new route", () =>
    Effect.gen(function* () {
      const loopback = (connectionId: string, host: string) =>
        [
          new BearerConnectionTarget({ ...LAN_TARGET, connectionId }),
          new BearerConnectionProfile({
            ...LAN_PROFILE,
            connectionId,
            httpBaseUrl: `http://${host}:3773/`,
            wsBaseUrl: `ws://${host}:3773/`,
          }),
        ] as const;
      const [savedTarget, savedProfile] = loopback("bearer:ip", "127.0.0.1");
      const [pastedTarget, pastedProfile] = loopback("bearer:localhost", "localhost");
      const harness = yield* makeHarness(
        [savedTarget, RELAY_TARGET],
        [savedProfile],
        [[savedTarget.connectionId, BEARER_CREDENTIAL]],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.register(lanRegistration(pastedTarget, pastedProfile));

        expect(routesOf(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toEqual([
          pastedTarget,
          savedTarget,
          RELAY_TARGET,
        ]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect(
    "adding a saved SSH host again replaces its route, whatever id it was saved under",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness([SSH_CONNECTION], [SSH_PROFILE]);
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const again = new SshConnectionTarget({
            ...SSH_CONNECTION,
            connectionId: "ssh-connection-new-id",
          });
          yield* registry.register(
            new SshConnectionRegistration({
              target: again,
              profile: new SshConnectionProfile({
                ...SSH_PROFILE,
                connectionId: again.connectionId,
              }),
            }),
          );

          expect(
            routesOf(yield* Ref.get(harness.storedTargets), SSH_CONNECTION.environmentId),
          ).toEqual([again]);
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      }),
  );

  it.effect("signing out of T3 Connect keeps an environment that still has a LAN route", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(
        [LAN_TARGET, RELAY_TARGET, SECOND_RELAY_TARGET],
        [LAN_PROFILE],
        [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.removeRelayEnvironments();

        const targets = yield* Ref.get(harness.storedTargets);
        expect(routesOf(targets, LAN_TARGET.environmentId)).toEqual([LAN_TARGET]);
        expect(hasRoutes(targets, SECOND_RELAY_TARGET.environmentId)).toBe(false);
        // Only the environment that lost its last route is forgotten.
        expect(yield* Ref.get(harness.cacheClears)).toEqual([SECOND_RELAY_TARGET.environmentId]);
        expect(
          (yield* SubscriptionRef.get(registry.entries)).get(LAN_TARGET.environmentId)?.target,
        ).toEqual(LAN_TARGET);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("reorders routes and rejects an order that drops one", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(
        [LAN_TARGET, RELAY_TARGET],
        [LAN_PROFILE],
        [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.reorderRoutes(LAN_TARGET.environmentId, ["relay", LAN_TARGET.connectionId]);
        expect(routesOf(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toEqual([
          RELAY_TARGET,
          LAN_TARGET,
        ]);

        const error = yield* registry
          .reorderRoutes(LAN_TARGET.environmentId, ["relay"])
          .pipe(Effect.flip);
        expect(error._tag).toBe("ConnectionBlockedError");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("removing the last route forgets the environment", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(
        [LAN_TARGET, RELAY_TARGET],
        [LAN_PROFILE],
        [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.removeRoute(LAN_TARGET.environmentId, LAN_TARGET.connectionId);
        expect(routesOf(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toEqual([
          RELAY_TARGET,
        ]);
        expect(yield* Ref.get(harness.cacheClears)).toEqual([]);

        yield* registry.removeRoute(LAN_TARGET.environmentId, "relay");
        expect(hasRoutes(yield* Ref.get(harness.storedTargets), LAN_TARGET.environmentId)).toBe(
          false,
        );
        expect(yield* Ref.get(harness.cacheClears)).toEqual([LAN_TARGET.environmentId]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("revokes GitHub routing trust when a route is added but keeps it on reorder", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([RELAY_TARGET]);
      let stored: ReadonlyArray<StoredGitHubRoutingPermission> = [];
      const permissions = yield* makeGitHubRoutingPermissions({
        read: Effect.sync(() => stored),
        write: (next) => Effect.sync(() => void (stored = next)),
      });
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const current = () =>
          SubscriptionRef.get(registry.entries).pipe(
            Effect.map((entries) => entries.get(RELAY_TARGET.environmentId)!),
          );
        yield* permissions.set(yield* current(), "read");
        yield* registry.register(lanRegistration());
        expect(yield* permissions.get(yield* current())).toBe("off");

        yield* permissions.set(yield* current(), "read");
        yield* registry.reorderRoutes(LAN_TARGET.environmentId, ["relay", LAN_TARGET.connectionId]);
        expect(yield* permissions.get(yield* current())).toBe("read");
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(GitHubRoutingPermissions, permissions),
        Effect.scoped,
      );
    }),
  );

  it.effect("tries the saved relay when the first direct address has lost its profile", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness([LAN_TARGET, RELAY_TARGET], [], [], {
        prepareRoute: (target) =>
          target._tag === "BearerConnectionTarget"
            ? profileMissingError(target.connectionId)
            : undefined,
      });
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        const state = yield* awaitConnectionState(
          registry,
          LAN_TARGET.environmentId,
          (current) => current.phase !== "connecting",
        );
        expect(state.phase).toBe("connected");
        expect(yield* Ref.get(harness.connectedRoutes)).toEqual(["relay"]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("loads saved routes grouped by environment, in saved order", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(
        [LAN_TARGET, BEARER_TARGET, RELAY_TARGET],
        [LAN_PROFILE, BEARER_PROFILE],
        [
          [LAN_TARGET.connectionId, BEARER_CREDENTIAL],
          [BEARER_TARGET.connectionId, BEARER_CREDENTIAL],
        ],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const entries = yield* SubscriptionRef.get(registry.entries);
        expect([...entries.keys()]).toEqual([
          LAN_TARGET.environmentId,
          BEARER_TARGET.environmentId,
        ]);
        expect(entries.get(LAN_TARGET.environmentId)?.alternateRoutes?.[0]?.target).toEqual(
          RELAY_TARGET,
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("saves the Tailscale mark when the server reports a learned address as tailnet", () =>
    Effect.gen(function* () {
      const httpBaseUrl = "http://100.101.102.103:3773/";
      const learnedId = `learned:${LAN_TARGET.environmentId}:http://100.101.102.103:3773@${LAN_TARGET.connectionId}`;
      const learned = new BearerConnectionTarget({ ...LAN_TARGET, connectionId: learnedId });
      // Learned by an earlier build, which saved no network.
      const learnedProfile = new BearerConnectionProfile({
        connectionId: learnedId,
        environmentId: LAN_TARGET.environmentId,
        label: LAN_TARGET.label,
        httpBaseUrl,
        wsBaseUrl: "ws://100.101.102.103:3773/",
        learned: true,
      });
      const harness = yield* makeHarness(
        [LAN_TARGET, learned],
        [LAN_PROFILE, learnedProfile],
        [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
        {
          directEndpoints: [
            { kind: "lan", httpBaseUrl: LAN_PROFILE.httpBaseUrl },
            { kind: "tailnet", httpBaseUrl },
          ],
        },
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        yield* registry.start;
        yield* SubscriptionRef.changes(registry.entries).pipe(
          Stream.map((entries) => entries.get(LAN_TARGET.environmentId)?.alternateRoutes?.[0]),
          Stream.filter(
            (route) => route !== undefined && connectionRouteLabel(route) === "Tailscale",
          ),
          Stream.runHead,
        );
        expect((yield* Ref.get(harness.storedProfiles)).get(learnedId)).toMatchObject({
          network: "tailscale",
          learned: true,
          httpBaseUrl,
        });
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("drops a learned route whose profile was not saved instead of duplicating it", () =>
    Effect.gen(function* () {
      const learnedId = `learned:${LAN_TARGET.environmentId}:100.64.0.9:3773@${LAN_TARGET.connectionId}`;
      const learned = new BearerConnectionTarget({ ...LAN_TARGET, connectionId: learnedId });
      // An earlier build saved the learned target twice and never its profile.
      const harness = yield* makeHarness(
        [LAN_TARGET, learned, learned],
        [LAN_PROFILE],
        [[LAN_TARGET.connectionId, BEARER_CREDENTIAL]],
      );
      yield* Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const entry = (yield* SubscriptionRef.get(registry.entries)).get(LAN_TARGET.environmentId);
        expect(entry?.target).toEqual(LAN_TARGET);
        expect(entry?.alternateRoutes ?? []).toEqual([]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});

describe("adding a computer T3 Connect lists (rule K)", () => {
  const MAC = new RelayConnectionTarget({
    environmentId: EnvironmentId.make("environment-mac"),
    label: "Mac",
  });
  const TOWER = new RelayConnectionTarget({
    environmentId: EnvironmentId.make("environment-tower"),
    label: "Tower",
  });
  const TOWER_REGISTRATION = new RelayConnectionRegistration({ target: TOWER });
  const key = (fill: number) => new Uint8Array(32).fill(fill);
  const configWith = (introductions: ServerConfig["introductions"]) =>
    (introductions === undefined ? {} : { introductions }) as ServerConfig;
  const towerIntroduction = (fill: number) => [
    {
      environmentId: TOWER.environmentId,
      serverKey: Base64Url.encode(key(fill)),
      label: "Tower",
    },
  ];

  /**
   * A device that saves the Mac on T3 Connect. The Mac's session delivers `configs` one at a
   * time after it connects; `delivered` completes once the device has handled all of them.
   */
  const deviceWithMac = Effect.fn("RuleK.deviceWithMac")(function* (options: {
    readonly saved?: ReadonlyArray<ConnectionTarget>;
    readonly profiles?: ReadonlyArray<ConnectionProfile>;
    readonly credentials?: ReadonlyArray<readonly [string, ConnectionCredential]>;
    readonly configs?: ReadonlyArray<ServerConfig>;
    readonly macEncrypted?: boolean;
    readonly beforeRegister?: (registration: ConnectionRegistration) => Effect.Effect<void>;
    /** The platform's computers, as the app's `PlatformConnectionSource` emits them. */
    readonly platform?: Stream.Stream<ReadonlyArray<PlatformConnectionRegistration>>;
    /** The computer whose session delivers `configs`; the Mac unless named. */
    readonly introducer?: EnvironmentId;
    readonly beforeList?: Effect.Effect<void, Persistence.ConnectionPersistenceError>;
  }) {
    const introducer = options.introducer ?? MAC.environmentId;
    const { trust } = memoryTrust();
    const delivered = yield* Deferred.make<void>();
    const readers = yield* Ref.make(0);
    const harness = yield* makeHarness(
      options.saved ?? [MAC],
      options.profiles ?? [],
      options.credentials ?? [],
      {
        encrypted: (target) =>
          target.environmentId === introducer && options.macEncrypted !== false,
        configSnapshots: (target) =>
          target.environmentId !== introducer
            ? undefined
            : Stream.concat(
                Stream.fromIterable(options.configs ?? []),
                // Pulled only after a reader handled every config before it. A trusted session's
                // configs have two readers (direct addresses and introductions); both must finish.
                // An unencrypted T3 Connect session teaches no routes, so it has one.
                Stream.fromEffect(
                  Ref.updateAndGet(readers, (count) => count + 1).pipe(
                    Effect.flatMap((count) =>
                      count >= (options.macEncrypted === false ? 1 : 2)
                        ? Deferred.succeed(delivered, undefined)
                        : Effect.void,
                    ),
                  ),
                ).pipe(Stream.drain),
              ).pipe(Stream.concat(Stream.never)),
        ...(options.beforeRegister === undefined
          ? {}
          : { beforeRegistrationRegister: options.beforeRegister }),
        ...(options.beforeList === undefined ? {} : { beforeList: options.beforeList }),
      },
    );
    const layerE2e = E2eClient.layer(
      {
        trust,
        primitives: fakeMacPrimitives,
        enrolledAt: () => "2026-12-11",
        openSocket: () => {
          throw new Error("No socket opens in this test.");
        },
        client: { surface: "mobile", appVersion: "test" },
      },
      globalThis.fetch,
    );
    const layerPlatform =
      options.platform === undefined
        ? Layer.empty
        : Layer.succeed(PlatformConnectionSource, { registrations: options.platform });
    const layer = Layer.provide(
      Layer.provideMerge(harness.layer, Introductions.layer),
      Layer.merge(layerE2e, layerPlatform),
    ).pipe(Layer.provideMerge(layerE2e));
    return { trust, harness, layer, delivered: Deferred.await(delivered) };
  });

  const start = Effect.gen(function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    yield* registry.start;
    return registry;
  });

  it.effect("without an introduction, Tower is not added", () =>
    Effect.gen(function* () {
      // Bug covered: the relay lists Tower and the device adds it on first use, so the relay
      // both introduces Tower and carries its first handshake.
      const device = yield* deviceWithMac({ configs: [configWith(undefined)] });
      yield* Effect.gen(function* () {
        const registry = yield* start;
        yield* device.delivered;
        const refused = yield* registry.register(TOWER_REGISTRATION).pipe(Effect.flip);
        expect(refused).toMatchObject({
          _tag: "RelayAdditionRefusedError",
          reason: "needs-confirming",
        });
        // The device is a phone (`surface: "mobile"`), so it is told to scan.
        expect(refused.message).toBe(
          "Scan this computer's pairing code, or connect to the computer that manages it so it can confirm it.",
        );
        expect(hasRoutes(yield* Ref.get(device.harness.storedTargets), TOWER.environmentId)).toBe(
          false,
        );
        expect(yield* Effect.promise(() => device.trust.readServerKey(TOWER.environmentId))).toBe(
          undefined,
        );
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect("an introduction over the Mac's encrypted session lets Tower in with its key", () =>
    Effect.gen(function* () {
      const keyAtRegistration: Array<Uint8Array | undefined> = [];
      let trust: ReturnType<typeof memoryTrust>["trust"] | undefined;
      const device = yield* deviceWithMac({
        configs: [configWith(undefined), configWith(towerIntroduction(7))],
        beforeRegister: (registration) =>
          registration.target.environmentId === TOWER.environmentId
            ? Effect.promise(() => trust!.readServerKey(TOWER.environmentId)).pipe(
                Effect.map((remembered) => void keyAtRegistration.push(remembered)),
              )
            : Effect.void,
      });
      trust = device.trust;
      yield* Effect.gen(function* () {
        const registry = yield* start;
        yield* device.delivered;
        const introductions = yield* Introductions.Introductions;
        expect([...(yield* SubscriptionRef.get(introductions.state)).introduced]).toEqual([
          TOWER.environmentId,
        ]);
        expect(yield* registry.register(TOWER_REGISTRATION)).toBe(true);
        // Remembered before it was saved: its first T3 Connect handshake is checked against it.
        expect(keyAtRegistration).toEqual([key(7)]);
        expect(hasRoutes(yield* Ref.get(device.harness.storedTargets), TOWER.environmentId)).toBe(
          true,
        );
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect("an introduction over T3 Connect without encryption is ignored", () =>
    Effect.gen(function* () {
      // Bug covered: the relay itself writes an introduction into a config it carries in the
      // clear, and so vouches for the computer it then impersonates.
      const device = yield* deviceWithMac({
        macEncrypted: false,
        configs: [configWith(towerIntroduction(7))],
      });
      yield* Effect.gen(function* () {
        const registry = yield* start;
        yield* device.delivered;
        expect(yield* Effect.promise(() => device.trust.readIntroductions())).toEqual([]);
        const refused = yield* registry.register(TOWER_REGISTRATION).pipe(Effect.flip);
        expect(refused).toMatchObject({ reason: "needs-confirming" });
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect("a conflicting introduction changes nothing and is reported once", () =>
    Effect.gen(function* () {
      const device = yield* deviceWithMac({
        configs: [configWith(towerIntroduction(9)), configWith(towerIntroduction(9))],
      });
      // This device reached Tower before, with another key.
      yield* Effect.promise(() =>
        device.trust.rememberServerKey(TOWER.environmentId, key(5), "2026-12-01"),
      );
      yield* Effect.gen(function* () {
        const registry = yield* start;
        yield* device.delivered;
        const introductions = yield* Introductions.Introductions;
        const state = yield* SubscriptionRef.get(introductions.state);
        // The alert names the saved computer that made the introduction, and says the key this
        // device already trusts stays in use.
        expect(state.conflicts).toEqual([
          {
            environmentId: TOWER.environmentId,
            label: "Tower",
            introducerLabel: "Mac",
            keepsRememberedKey: true,
          },
        ]);
        expect(Introductions.introductionConflictTitle(state.conflicts[0]!)).toBe(
          "Key conflict for Tower",
        );
        expect(Introductions.introductionConflictMessage(state.conflicts[0]!)).toBe(
          "Mac reports a different key for Tower. Nothing changed: this device keeps the key it already trusts.",
        );
        expect(state.introduced.size).toBe(0);
        expect(
          yield* Effect.promise(() => device.trust.readServerKey(TOWER.environmentId)),
        ).toEqual(key(5));
        // Once shown, the same conflict arriving again raises nothing.
        yield* introductions.dismissConflict(TOWER.environmentId);
        yield* learnIntroductions(
          { e2e: Option.some(yield* E2eClient.E2eClient), service: Option.some(introductions) },
          { environmentId: MAC.environmentId, label: "Mac" },
          { trusted: true, introductions: towerIntroduction(9) },
        );
        expect((yield* SubscriptionRef.get(introductions.state)).conflicts).toEqual([]);
        // Adding Tower checks it against the key it remembered, never the new one.
        expect(yield* registry.register(TOWER_REGISTRATION)).toBe(true);
        expect(
          yield* Effect.promise(() => device.trust.readServerKey(TOWER.environmentId)),
        ).toEqual(key(5));
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect("two introducers that disagree are both named, and Tower is not added", () =>
    Effect.gen(function* () {
      // Bug covered: the alert blamed whichever introducer reported second and said this
      // device would use neither key, as if it held one.
      const laptop = EnvironmentId.make("environment-laptop");
      const device = yield* deviceWithMac({ configs: [configWith(towerIntroduction(7))] });
      yield* Effect.gen(function* () {
        const registry = yield* start;
        yield* device.delivered;
        const introductions = yield* Introductions.Introductions;
        yield* learnIntroductions(
          { e2e: Option.some(yield* E2eClient.E2eClient), service: Option.some(introductions) },
          {
            environmentId: laptop,
            label: "Laptop",
            labelOf: (id) => (id === MAC.environmentId ? "Mac" : undefined),
          },
          { trusted: true, introductions: towerIntroduction(9) },
        );
        const [conflict] = (yield* SubscriptionRef.get(introductions.state)).conflicts;
        expect(conflict).toEqual({
          environmentId: TOWER.environmentId,
          label: "Tower",
          introducerLabel: "Laptop",
          otherIntroducerLabel: "Mac",
          keepsRememberedKey: false,
        });
        expect(Introductions.introductionConflictMessage(conflict!)).toBe(
          "Mac and Laptop report different keys for Tower. It was not added.",
        );
        const refused = yield* registry.register(TOWER_REGISTRATION).pipe(Effect.flip);
        expect(refused).toMatchObject({ reason: "needs-confirming" });
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect("removing a computer's remembered key lets the kept introduction take effect", () =>
    Effect.gen(function* () {
      // Bug covered: after Tower was re-keyed on purpose and removed from the device, the Mac's
      // introduction of the new key stayed unused until the Mac reconnected.
      const device = yield* deviceWithMac({
        saved: [MAC, TOWER],
        configs: [configWith(towerIntroduction(9))],
      });
      yield* Effect.promise(() =>
        device.trust.rememberServerKey(TOWER.environmentId, key(5), "2026-12-01"),
      );
      yield* Effect.gen(function* () {
        const registry = yield* start;
        yield* device.delivered;
        const introductions = yield* Introductions.Introductions;
        expect((yield* SubscriptionRef.get(introductions.state)).introduced.size).toBe(0);
        yield* registry.remove(TOWER.environmentId);
        expect([...(yield* SubscriptionRef.get(introductions.state)).introduced]).toEqual([
          TOWER.environmentId,
        ]);
        expect(yield* registry.register(TOWER_REGISTRATION)).toBe(true);
        expect(
          yield* Effect.promise(() => device.trust.readServerKey(TOWER.environmentId)),
        ).toEqual(key(9));
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect("a device with no saved computer adds its first one as before", () =>
    Effect.gen(function* () {
      const device = yield* deviceWithMac({ saved: [] });
      yield* Effect.gen(function* () {
        const registry = yield* start;
        expect(yield* registry.register(new RelayConnectionRegistration({ target: MAC }))).toBe(
          true,
        );
        // The second one is held to rule K.
        const refused = yield* registry.register(TOWER_REGISTRATION).pipe(Effect.flip);
        expect(refused).toMatchObject({ reason: "needs-confirming" });
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  // Tower saved over its LAN address only, as a LAN pairing link from before `sk` leaves it.
  const TOWER_LAN = new BearerConnectionTarget({
    environmentId: TOWER.environmentId,
    label: "Tower",
    connectionId: "bearer:tower-lan",
  });
  const TOWER_LAN_PROFILE = new BearerConnectionProfile({
    connectionId: TOWER_LAN.connectionId,
    environmentId: TOWER.environmentId,
    label: "Tower",
    httpBaseUrl: "http://192.168.1.20:3773/",
    wsBaseUrl: "ws://192.168.1.20:3773/",
  });
  const towerSavedOnLan = {
    saved: [MAC, TOWER_LAN],
    profiles: [TOWER_LAN_PROFILE],
    credentials: [[TOWER_LAN.connectionId, BEARER_CREDENTIAL]] as const,
  };
  const relayRoutes = (targets: ReadonlyArray<ConnectionTarget>) =>
    routesOf(targets, TOWER.environmentId).filter(
      (target) => target._tag === "RelayConnectionTarget",
    );

  it.effect("a T3 Connect route for a saved computer without a key is refused", () =>
    Effect.gen(function* () {
      // Bug covered: a computer paired on the LAN without `sk` got a T3 Connect route whose
      // first handshake the relay carried, so the relay could answer in its place.
      const device = yield* deviceWithMac({ ...towerSavedOnLan, configs: [configWith(undefined)] });
      yield* Effect.gen(function* () {
        const registry = yield* start;
        yield* device.delivered;
        const refused = yield* registry.register(TOWER_REGISTRATION).pipe(Effect.flip);
        expect(refused).toMatchObject({ reason: "needs-confirming" });
        expect(refused.message).toBe(Introductions.RELAY_NEEDS_CONFIRMING.phone);
        expect(relayRoutes(yield* Ref.get(device.harness.storedTargets))).toEqual([]);
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect("a T3 Connect route for a saved computer remembers the introduced key first", () =>
    Effect.gen(function* () {
      const keyAtRegistration: Array<Uint8Array | undefined> = [];
      let trust: ReturnType<typeof memoryTrust>["trust"] | undefined;
      const device = yield* deviceWithMac({
        ...towerSavedOnLan,
        configs: [configWith(towerIntroduction(7))],
        beforeRegister: (registration) =>
          registration._tag === "RelayConnectionRegistration" &&
          registration.target.environmentId === TOWER.environmentId
            ? Effect.promise(() => trust!.readServerKey(TOWER.environmentId)).pipe(
                Effect.map((remembered) => void keyAtRegistration.push(remembered)),
              )
            : Effect.void,
      });
      trust = device.trust;
      yield* Effect.gen(function* () {
        const registry = yield* start;
        yield* device.delivered;
        expect(yield* registry.register(TOWER_REGISTRATION)).toBe(true);
        expect(keyAtRegistration).toEqual([key(7)]);
        expect(relayRoutes(yield* Ref.get(device.harness.storedTargets))).toHaveLength(1);
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect("signing out of T3 Connect and back in keeps a saved computer's key", () =>
    Effect.gen(function* () {
      // Bug covered: signing out removed Tower's T3 Connect route and forgot its key although
      // Tower stayed saved on the LAN, so rule K refused its T3 Connect route after signing in.
      const device = yield* deviceWithMac({
        ...towerSavedOnLan,
        saved: [...towerSavedOnLan.saved, TOWER],
      });
      yield* Effect.promise(() =>
        device.trust.rememberServerKey(TOWER.environmentId, key(7), "2026-12-11"),
      );
      yield* Effect.gen(function* () {
        const registry = yield* start;
        yield* registry.removeRelayEnvironments();
        const targets = yield* Ref.get(device.harness.storedTargets);
        expect(relayRoutes(targets)).toEqual([]);
        expect(hasRoutes(targets, TOWER.environmentId)).toBe(true);
        expect(
          yield* Effect.promise(() => device.trust.readServerKey(TOWER.environmentId)),
        ).toEqual(key(7));
        expect(yield* registry.register(TOWER_REGISTRATION)).toBe(true);
        expect(relayRoutes(yield* Ref.get(device.harness.storedTargets))).toHaveLength(1);
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect("needsConfirming says exactly what register would refuse", () =>
    Effect.gen(function* () {
      const device = yield* deviceWithMac({ ...towerSavedOnLan });
      yield* Effect.gen(function* () {
        const registry = yield* start;
        const e2e = Option.some(yield* E2eClient.E2eClient);
        const saved = yield* SubscriptionRef.get(registry.entries);
        const other = EnvironmentId.make("environment-other");
        const ask = (
          entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
          id: EnvironmentId,
        ) => Introductions.needsConfirming(e2e, entries, id, true);
        // Nothing saved: the first computer is exempt.
        expect(yield* ask(new Map(), other)).toBe(false);
        // A new computer, and a saved one without T3 Connect, with no key.
        expect(yield* ask(saved, other)).toBe(true);
        expect(yield* ask(saved, TOWER.environmentId)).toBe(true);
        // A computer that already has its T3 Connect route is not an addition.
        expect(yield* ask(saved, MAC.environmentId)).toBe(false);
        // A remembered key, or one introduced, lets either in.
        yield* Effect.promise(() => device.trust.rememberServerKey(other, key(3), "2026-12-11"));
        expect(yield* ask(saved, other)).toBe(false);
        yield* Effect.promise(() =>
          device.trust.replaceIntroductions(MAC.environmentId, [
            { environmentId: TOWER.environmentId, publicKey: key(7), label: "Tower" },
          ]),
        );
        expect(yield* ask(saved, TOWER.environmentId)).toBe(false);
        // And register agrees with each answer.
        expect(yield* registry.register(TOWER_REGISTRATION)).toBe(true);
        expect(
          yield* registry.register(
            new RelayConnectionRegistration({
              target: new RelayConnectionTarget({ environmentId: other, label: "Other" }),
            }),
          ),
        ).toBe(true);
        const stranger = EnvironmentId.make("environment-stranger");
        expect(yield* ask(yield* SubscriptionRef.get(registry.entries), stranger)).toBe(true);
        const refused = yield* registry
          .register(
            new RelayConnectionRegistration({
              target: new RelayConnectionTarget({ environmentId: stranger, label: "Stranger" }),
            }),
          )
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ reason: "needs-confirming" });
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect("a T3 Connect addition waits for the platform's first reconciliation", () =>
    Effect.gen(function* () {
      // Bug covered: on desktop the welcome wizard registered before the local computer was
      // reconciled, so the device looked empty and the relay's computer came in on first use.
      const platform = yield* Queue.unbounded<ReadonlyArray<PlatformConnectionRegistration>>();
      const device = yield* deviceWithMac({ saved: [], platform: Stream.fromQueue(platform) });
      yield* Effect.gen(function* () {
        const registry = yield* start;
        const adding = yield* registry
          .register(new RelayConnectionRegistration({ target: MAC }))
          .pipe(Effect.flip, Effect.forkChild);
        yield* Effect.yieldNow;
        expect(adding.pollUnsafe()).toBeUndefined();
        expect(hasRoutes(yield* Ref.get(device.harness.storedTargets), MAC.environmentId)).toBe(
          false,
        );
        yield* Queue.offer(platform, [new PrimaryConnectionRegistration({ target: TARGET })]);
        expect(yield* Fiber.join(adding)).toMatchObject({ reason: "needs-confirming" });
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect("a T3 Connect addition waits at most 10 seconds for the platform, then refuses", () =>
    Effect.gen(function* () {
      // Bug covered: the wait had no end, so a local lookup that never finished held every
      // registration queued behind it, and rows said nothing needed confirming meanwhile.
      const platform = yield* Queue.unbounded<ReadonlyArray<PlatformConnectionRegistration>>();
      const device = yield* deviceWithMac({ saved: [], platform: Stream.fromQueue(platform) });
      yield* Effect.gen(function* () {
        const registry = yield* start;
        const e2e = Option.some(yield* E2eClient.E2eClient);
        const ask = Effect.gen(function* () {
          return yield* Introductions.needsConfirming(
            e2e,
            yield* SubscriptionRef.get(registry.entries),
            MAC.environmentId,
            yield* SubscriptionRef.get(registry.platformSettled),
          );
        });
        // Nothing is saved yet, but the local computer is not known either.
        expect(yield* ask).toBe(true);
        const adding = yield* registry
          .register(new RelayConnectionRegistration({ target: MAC }))
          .pipe(Effect.flip, Effect.forkChild);
        // Other registrations do not wait behind it.
        expect(
          yield* registry.register(
            new BearerConnectionRegistration({
              target: BEARER_TARGET,
              profile: BEARER_PROFILE,
              credential: BEARER_CREDENTIAL,
            }),
          ),
        ).toBe(true);
        yield* TestClock.adjust("9 seconds");
        expect(adding.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 second");
        const refused = yield* Fiber.join(adding);
        expect(refused).toMatchObject({ reason: "unavailable", startingUp: true });
        expect(refused.message).toBe("Still starting up. Try again in a moment.");
        expect(hasRoutes(yield* Ref.get(device.harness.storedTargets), MAC.environmentId)).toBe(
          false,
        );
        // Once the platform is known, rule K decides as usual.
        yield* Queue.offer(platform, [new PrimaryConnectionRegistration({ target: TARGET })]);
        yield* SubscriptionRef.changes(registry.platformSettled).pipe(
          Stream.filter((settled) => settled),
          Stream.runHead,
        );
        expect(yield* ask).toBe(true);
        const later = yield* registry
          .register(new RelayConnectionRegistration({ target: MAC }))
          .pipe(Effect.flip);
        expect(later).toMatchObject({ reason: "needs-confirming" });
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect("this computer is there when the saved list cannot be read, the others follow", () =>
    Effect.gen(function* () {
      // Bug covered: one failed read left the window without any computer until a restart.
      const readable = yield* Ref.make(false);
      const device = yield* deviceWithMac({
        saved: [MAC],
        platform: Stream.concat(
          Stream.succeed([new PrimaryConnectionRegistration({ target: TARGET })]),
          Stream.never,
        ),
        beforeList: Effect.flatMap(Ref.get(readable), (ok) =>
          ok
            ? Effect.void
            : Effect.fail(
                new Persistence.ConnectionPersistenceError({
                  operation: "list-targets",
                  message: "The disk is full.",
                }),
              ),
        ),
      });
      yield* Effect.gen(function* () {
        const registry = yield* start;
        const has = (environmentId: EnvironmentId) =>
          SubscriptionRef.changes(registry.entries).pipe(
            Stream.filter((entries) => entries.has(environmentId)),
            Stream.runHead,
          );
        yield* has(TARGET.environmentId);
        yield* awaitConnectionState(
          registry,
          TARGET.environmentId,
          (state) => state.phase === "connected",
        );
        expect((yield* SubscriptionRef.get(registry.entries)).size).toBe(1);
        // What is saved is not known, so no computer counts as the first one added.
        expect(yield* SubscriptionRef.get(registry.platformSettled)).toBe(false);
        const adding = yield* registry
          .register(TOWER_REGISTRATION)
          .pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        expect(yield* Fiber.join(adding)).toMatchObject({ reason: "unavailable" });

        yield* Ref.set(readable, true);
        yield* TestClock.adjust("30 seconds");
        yield* has(MAC.environmentId);
        yield* awaitConnectionState(
          registry,
          MAC.environmentId,
          (state) => state.phase === "connected",
        );
        expect(yield* SubscriptionRef.get(registry.platformSettled)).toBe(true);
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect("a platform computer leaving takes its introductions with it", () =>
    Effect.gen(function* () {
      // Bug covered: the local server (the Mac's own desktop app) introduced Tower and was then
      // removed by the platform, but its introduction stayed in effect.
      const platform = yield* Queue.unbounded<ReadonlyArray<PlatformConnectionRegistration>>();
      const device = yield* deviceWithMac({
        saved: [MAC],
        platform: Stream.fromQueue(platform),
        introducer: TARGET.environmentId,
        configs: [configWith(towerIntroduction(7))],
      });
      yield* Effect.gen(function* () {
        const registry = yield* start;
        yield* Queue.offer(platform, [new PrimaryConnectionRegistration({ target: TARGET })]);
        yield* device.delivered;
        const introductions = yield* Introductions.Introductions;
        expect([...(yield* SubscriptionRef.get(introductions.state)).introduced]).toEqual([
          TOWER.environmentId,
        ]);
        yield* Queue.offer(platform, []);
        yield* SubscriptionRef.changes(registry.entries).pipe(
          Stream.filter((entries) => !entries.has(TARGET.environmentId)),
          Stream.runHead,
        );
        expect((yield* SubscriptionRef.get(introductions.state)).introduced.size).toBe(0);
        expect(yield* Effect.promise(() => device.trust.readIntroductions())).toEqual([]);
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect("a platform source that ends without computers leaves the first addition free", () =>
    Effect.gen(function* () {
      const device = yield* deviceWithMac({ saved: [], platform: Stream.empty });
      yield* Effect.gen(function* () {
        const registry = yield* start;
        expect(yield* registry.register(new RelayConnectionRegistration({ target: MAC }))).toBe(
          true,
        );
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect("a crash between remembering Tower's key and saving Tower leaves a safe state", () =>
    Effect.gen(function* () {
      let failOnce = true;
      const device = yield* deviceWithMac({
        configs: [configWith(towerIntroduction(7))],
        beforeRegister: (registration) =>
          registration.target.environmentId === TOWER.environmentId && failOnce
            ? Effect.sync(() => {
                failOnce = false;
              }).pipe(Effect.andThen(Effect.die(new Error("killed"))))
            : Effect.void,
      });
      yield* Effect.gen(function* () {
        const registry = yield* start;
        yield* device.delivered;
        yield* registry.register(TOWER_REGISTRATION).pipe(Effect.exit);
        // Not saved, but its key is the introduced one, so adding it later checks Tower
        // against exactly what the Mac vouched for.
        expect(hasRoutes(yield* Ref.get(device.harness.storedTargets), TOWER.environmentId)).toBe(
          false,
        );
        expect(
          yield* Effect.promise(() => device.trust.readServerKey(TOWER.environmentId)),
        ).toEqual(key(7));
        expect(yield* registry.register(TOWER_REGISTRATION)).toBe(true);
      }).pipe(Effect.provide(device.layer), Effect.scoped);
    }),
  );

  it.effect(
    "keeps a restarting platform backend registered while dropping its cached bearer and stopping dials",
    () =>
      Effect.gen(function* () {
        const wslTarget = new BearerConnectionTarget({
          environmentId: EnvironmentId.make("wsl-ubuntu-env"),
          connectionId: "local:wsl:ubuntu",
          label: "WSL (Ubuntu)",
        });
        const wslAt = (port: number, token: string) =>
          new BearerConnectionRegistration({
            target: wslTarget,
            profile: new BearerConnectionProfile({
              connectionId: wslTarget.connectionId,
              environmentId: wslTarget.environmentId,
              label: wslTarget.label,
              httpBaseUrl: `http://127.0.0.1:${port}/`,
              wsBaseUrl: `ws://127.0.0.1:${port}/`,
            }),
            credential: new BearerConnectionCredential({ token }),
          });
        const platform = yield* Queue.unbounded<ReadonlyArray<PlatformConnectionRegistration>>();
        const device = yield* deviceWithMac({ saved: [], platform: Stream.fromQueue(platform) });
        yield* Effect.gen(function* () {
          const registry = yield* start;

          yield* Queue.offer(platform, [wslAt(4773, "wsl-bearer-1")]);
          yield* SubscriptionRef.changes(registry.entries).pipe(
            Stream.filter((entries) => entries.has(wslTarget.environmentId)),
            Stream.runHead,
          );
          expect(
            (yield* Ref.get(device.harness.storedCredentials)).get(wslTarget.connectionId),
          ).toEqual(new BearerConnectionCredential({ token: "wsl-bearer-1" }));

          // While WSL restarts, the entry stays enabled in the catalog (drafts/chats preserved),
          // its old bearer token is removed, and the supervisor does not dial port 4773.
          yield* Queue.offer(platform, [new OfflinePlatformRegistration({ target: wslTarget })]);
          yield* SubscriptionRef.changes(registry.entries).pipe(
            Stream.filter((entries) => {
              const entry = entries.get(wslTarget.environmentId);
              return entry !== undefined && Option.isNone(entry.profile);
            }),
            Stream.runHead,
          );
          const offlineEntry = (yield* SubscriptionRef.get(registry.entries)).get(
            wslTarget.environmentId,
          );
          expect(offlineEntry?.enabled).toBe(true);
          expect(
            (yield* Ref.get(device.harness.storedCredentials)).has(wslTarget.connectionId),
          ).toBe(false);
          expect(yield* Ref.get(device.harness.ownedDataClears)).toEqual([]);
          expect(yield* Ref.get(device.harness.cacheClears)).toEqual([]);

          const connectsBefore = (yield* Ref.get(device.harness.connectedRoutes)).length;
          yield* TestClock.adjust("10 seconds");
          for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow;
          expect((yield* Ref.get(device.harness.connectedRoutes)).length).toBe(connectsBefore);

          // Once WSL answers on a new port, the fresh bearer is installed and connects again.
          yield* Queue.offer(platform, [wslAt(4774, "wsl-bearer-2")]);
          yield* SubscriptionRef.changes(registry.entries).pipe(
            Stream.filter((entries) => {
              const entry = entries.get(wslTarget.environmentId);
              return entry !== undefined && Option.isSome(entry.profile);
            }),
            Stream.runHead,
          );
          expect(
            (yield* Ref.get(device.harness.storedCredentials)).get(wslTarget.connectionId),
          ).toEqual(new BearerConnectionCredential({ token: "wsl-bearer-2" }));
        }).pipe(Effect.provide(device.layer), Effect.scoped);
      }),
  );
});
