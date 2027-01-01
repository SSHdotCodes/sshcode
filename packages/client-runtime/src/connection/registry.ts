import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ClientCapabilities from "../platform/capabilities.ts";
import {
  BearerConnectionRegistration,
  type ConnectionCatalogEntry,
  type ConnectionCredential,
  type ConnectionProfile,
  type ConnectionRegistration,
  type ConnectionRoute,
  type PlatformConnectionRegistration,
  type PrimaryConnectionRegistration,
  SshConnectionProfile,
  connectionRegistrationCatalogEntry,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as Connectivity from "./connectivity.ts";
import type {
  ConnectionAttemptError,
  ConnectionTarget,
  NetworkStatus,
  PersistedConnectionTarget,
  SupervisorConnectionState,
} from "./model.ts";
import { ConnectionBlockedError } from "./model.ts";
import * as Persistence from "../platform/persistence.ts";
import { PlatformConnectionSource } from "../platform/source.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import {
  clearPlaintextChoice,
  E2eClient,
  plaintextChoiceHostPort,
  rememberPlaintextChoice,
} from "../e2e/client.ts";
import * as ConnectionDriver from "./driver.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import { ConnectionTimings } from "./timings.ts";
import {
  admitRelayAddition,
  forgetIntroductions,
  Introductions,
  learnIntroductions,
  refreshIntroductions,
  type RelayAdditionRefusedError,
  startingUpRefusal,
} from "./introductions.ts";
import {
  GitHubRoutingPermissions,
  gitHubRoutingConnectionKey,
} from "./githubRoutingPermissions.ts";
import {
  RELAY_ROUTE_ID,
  connectionRouteId,
  connectionRoutes,
  credentialConnectionId,
  entryWithRoutes,
  findRouteToSameAddress,
  hasSavedBearerRoute,
  mergeLearnedRoutes,
  routesAfterRemoving,
  upsertRoute,
  type ReportedEndpoint,
} from "./routes.ts";

const isSshConnectionProfile = Schema.is(SshConnectionProfile);

function unsupportedState(
  entry: ConnectionCatalogEntry,
): Pick<ConnectionCatalogEntry, "unsupportedReason" | "serverUpdateRequired"> {
  return {
    ...(entry.unsupportedReason === undefined
      ? {}
      : { unsupportedReason: entry.unsupportedReason }),
    ...(entry.serverUpdateRequired === true ? { serverUpdateRequired: true } : {}),
  };
}

export class EnvironmentNotRegisteredError extends Schema.TaggedError<EnvironmentNotRegisteredError>()(
  "EnvironmentNotRegisteredError",
  {
    environmentId: EnvironmentId,
  },
) {
  override get message(): string {
    return "This computer is not connected here.";
  }
}

export class PlatformEnvironmentRemovalError extends Schema.TaggedError<PlatformEnvironmentRemovalError>()(
  "PlatformEnvironmentRemovalError",
  {
    environmentId: EnvironmentId,
  },
) {
  override get message(): string {
    return "This computer belongs to this app, so it cannot be removed.";
  }
}

/** How long a T3 Connect addition waits for the platform's computers before it is refused. */
const PLATFORM_SETTLE_WAIT = Duration.seconds(10);
const SAVED_LIST_RETRY = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

export class EnvironmentRegistry extends Context.Service<
  EnvironmentRegistry,
  {
    readonly entries: SubscriptionRef.SubscriptionRef<
      ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
    >;
    readonly networkStatus: SubscriptionRef.SubscriptionRef<NetworkStatus>;
    /**
     * True once the saved list was read, and the platform's computers were first reconciled, or
     * its source ended, or there is none. Until then a computer may be missing from `entries`
     * (rule K).
     */
    readonly platformSettled: SubscriptionRef.SubscriptionRef<boolean>;
    /**
     * Starts saved environments, and follows the platform's computers when a
     * `PlatformConnectionSource` is present.
     */
    readonly start: Effect.Effect<void>;
    /**
     * Saves a user registration. Succeeds with `false` and changes nothing when
     * the environment is platform-managed. A renewal changes only the matching
     * route’s credential, provided its saved entry is still current and enabled.
     */
    readonly register: (
      registration: ConnectionRegistration,
      onlyIfCurrent?: ConnectionCatalogEntry,
    ) => Effect.Effect<boolean, Persistence.ConnectionPersistenceError | RelayAdditionRefusedError>;
    readonly registerPlatform: (registration: PrimaryConnectionRegistration) => Effect.Effect<void>;
    readonly reconcilePlatform: (
      registrations: ReadonlyArray<PlatformConnectionRegistration>,
    ) => Effect.Effect<void>;
    /**
     * Forgets a saved environment and its remembered server key. `forgetPin` also forgets its
     * E2E enrollment pin, so a computer that was reset can enroll again. Only the user's own
     * Remove passes it: automatic removals act on what a server reports, and a server that
     * could make this device drop a pin could get a swapped key accepted as a first use.
     */
    readonly remove: (
      environmentId: EnvironmentId,
      options?: { readonly forgetPin?: boolean },
    ) => Effect.Effect<
      void,
      | Persistence.ConnectionPersistenceError
      | ConnectionAttemptError
      | EnvironmentNotRegisteredError
      | PlatformEnvironmentRemovalError
    >;
    /**
     * Drops one route. Removing an environment's last route removes the
     * environment, the same as `remove`.
     */
    readonly removeRoute: (
      environmentId: EnvironmentId,
      routeId: string,
    ) => Effect.Effect<
      void,
      | Persistence.ConnectionPersistenceError
      | ConnectionAttemptError
      | EnvironmentNotRegisteredError
      | PlatformEnvironmentRemovalError
    >;
    /** Reorders an environment's routes; `routeIds` lists every route, preferred first. */
    readonly reorderRoutes: (
      environmentId: EnvironmentId,
      routeIds: ReadonlyArray<string>,
    ) => Effect.Effect<
      void,
      | Persistence.ConnectionPersistenceError
      | EnvironmentNotRegisteredError
      | PlatformEnvironmentRemovalError
      | ConnectionBlockedError
    >;
    /**
     * Drops the T3 Connect route of every environment, after a cloud sign-out
     * or account change. Environments with no other route are removed.
     */
    readonly removeRelayEnvironments: () => Effect.Effect<
      void,
      | Persistence.ConnectionPersistenceError
      | ConnectionAttemptError
      | PlatformEnvironmentRemovalError
    >;
    readonly retryNow: (environmentId: EnvironmentId) => Effect.Effect<void>;
    /**
     * The user's answer to a failure with `plaintextOffer`: this environment may connect
     * without encryption, at the T3 Connect address it was last reached at, whenever its
     * encrypted connection cannot be made. It still tries the encrypted connection first, and
     * `SupervisorConnectionState.encryption` says which one is live. Retries at once.
     */
    readonly connectWithoutEncryption: (environmentId: EnvironmentId) => Effect.Effect<void>;
    /**
     * Takes that choice back. A connection made by it is dropped, and the next one is
     * encrypted or fails with the offer again.
     */
    readonly stopConnectingWithoutEncryption: (environmentId: EnvironmentId) => Effect.Effect<void>;
    /**
     * Switches a saved environment on or off. Off drops the socket, stops the
     * retry ladder, and persists so the next launch stays off. Registration,
     * credentials, and cache are untouched.
     */
    readonly setEnabled: (
      environmentId: EnvironmentId,
      enabled: boolean,
    ) => Effect.Effect<
      void,
      | EnvironmentNotRegisteredError
      | Persistence.ConnectionPersistenceError
      | ConnectionBlockedError
    >;
    readonly setCompatibility: (
      environmentId: EnvironmentId,
      error: ConnectionBlockedError | null,
    ) => Effect.Effect<void, Persistence.ConnectionPersistenceError>;
    readonly state: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<SupervisorConnectionState, EnvironmentNotRegisteredError>;
    readonly stateChanges: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<SupervisorConnectionState, EnvironmentNotRegisteredError>;
    readonly run: <A, E, R>(
      environmentId: EnvironmentId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<
      A,
      E | EnvironmentNotRegisteredError,
      Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
    >;
    readonly runStream: <A, E, R>(
      environmentId: EnvironmentId,
      stream: Stream.Stream<A, E, R>,
    ) => Stream.Stream<
      A,
      E | EnvironmentNotRegisteredError,
      Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
    >;
    readonly followStream: <A, E, R>(
      environmentId: EnvironmentId,
      stream: Stream.Stream<A, E, R>,
    ) => Stream.Stream<A, E, Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>>;
  }
>()("@t3tools/client-runtime/connection/registry/EnvironmentRegistry") {}

interface EnvironmentServiceScope {
  readonly entry: ConnectionCatalogEntry;
  readonly supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  readonly scope: Scope.Closeable;
}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const registryScope = yield* Scope.Scope;
  const storage = yield* Persistence.ConnectionTargetStore;
  const registrations = yield* Persistence.ConnectionRegistrationStore;
  const cache = yield* Persistence.EnvironmentCacheStore;
  const ownedDataCleanup = yield* Persistence.EnvironmentOwnedDataCleanup;
  const profiles = yield* ConnectionProfileStore.ConnectionProfileStore;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const githubRoutingPermissions = yield* GitHubRoutingPermissions;
  const connectivity = yield* Connectivity.Connectivity;
  const driver = yield* ConnectionDriver.ConnectionDriver;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  // Supervisors are made later, in whichever fiber adds the environment.
  const timings = yield* ConnectionTimings;
  const ssh = yield* ClientCapabilities.SshEnvironmentGateway;
  const e2e = yield* Effect.serviceOption(E2eClient);
  const platformSource = yield* Effect.serviceOption(PlatformConnectionSource);
  /**
   * True once the saved list was read and the platform's computers were first reconciled, or its
   * source ended without any. Until then a computer may be missing from `entries`, so rule K's
   * "nothing saved yet" cannot be decided.
   */
  const platformSettled = yield* SubscriptionRef.make(false);
  const unsettled = new Set<"saved" | "platform">(["saved", "platform"]);
  const settle = (part: "saved" | "platform") =>
    Effect.suspend(() => {
      unsettled.delete(part);
      return SubscriptionRef.set(platformSettled, unsettled.size === 0);
    });
  if (Option.isNone(platformSource)) yield* settle("platform");
  const introductionServices = {
    e2e,
    service: yield* Effect.serviceOption(Introductions),
  };
  /** Relay additions decide rule K one at a time, so two cannot both count as the first. */
  const relayAdmission = yield* Semaphore.make(1);
  const loadRoute = Effect.fn("EnvironmentRegistry.loadRoute")(function* (
    target: ConnectionTarget,
  ) {
    const profile: Option.Option<ConnectionProfile> =
      target._tag === "BearerConnectionTarget" || target._tag === "SshConnectionTarget"
        ? yield* profiles.get(target.connectionId)
        : Option.none();
    return { target, profile } satisfies ConnectionRoute;
  });
  const loadEntry = Effect.fn("EnvironmentRegistry.loadCatalogEntry")(function* (
    targets: ReadonlyArray<ConnectionTarget>,
    enabled: boolean,
  ) {
    const loaded = yield* Effect.forEach(targets, loadRoute, { concurrency: "unbounded" });
    // A learned route without its profile has no address to reach; it is
    // learned again on the next connection. A paired route keeps its slot
    // so its missing profile still surfaces as a connection error.
    const seen = new Set<string>();
    const usable = loaded.filter((route) => {
      const id = connectionRouteId(route.target);
      if (seen.has(id)) return false;
      seen.add(id);
      return !(id.startsWith("learned:") && Option.isNone(route.profile));
    });
    const routes = usable.length > 0 ? usable : loaded.slice(0, 1);
    const first = routes[0]!;
    return entryWithRoutes({ target: first.target, profile: first.profile, enabled }, routes);
  });
  const loadSavedEntry = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const targets = (yield* storage.list).filter(
      (target) => target.environmentId === environmentId,
    );
    if (targets.length === 0) return undefined;
    return yield* loadEntry(targets, !(yield* storage.listDisabled).includes(environmentId));
  });
  const loadSaved = Effect.gen(function* () {
    const disabledEnvironmentIds = new Set(yield* storage.listDisabled);
    const persistedRoutesByEnvironment = new Map<EnvironmentId, Array<ConnectionTarget>>();
    for (const target of yield* storage.list) {
      const routes = persistedRoutesByEnvironment.get(target.environmentId) ?? [];
      routes.push(target);
      persistedRoutesByEnvironment.set(target.environmentId, routes);
    }
    return new Map<EnvironmentId, ConnectionCatalogEntry>(
      yield* Effect.forEach(
        persistedRoutesByEnvironment,
        ([environmentId, targets]) =>
          loadEntry(targets, !disabledEnvironmentIds.has(environmentId)).pipe(
            Effect.map((entry) => [environmentId, entry] as const),
          ),
        { concurrency: "unbounded" },
      ),
    );
  }).pipe(Effect.withSpan("EnvironmentRegistry.loadSaved"));
  // A list that cannot be read hides the other computers for now, never the platform's own one.
  const savedAtStart = yield* loadSaved.pipe(
    Effect.asSome,
    Effect.catch((error) =>
      Effect.logWarning("Could not read the saved computers. Trying again.", { error }).pipe(
        Effect.as(Option.none<Map<EnvironmentId, ConnectionCatalogEntry>>()),
      ),
    ),
  );
  if (Option.isSome(savedAtStart)) yield* settle("saved");
  const initialEntries = Option.getOrElse(
    savedAtStart,
    () => new Map<EnvironmentId, ConnectionCatalogEntry>(),
  );
  const entries =
    yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(initialEntries);
  const networkStatus = yield* SubscriptionRef.make(yield* connectivity.status);
  const serviceScopes = yield* SubscriptionRef.make<
    ReadonlyMap<EnvironmentId, EnvironmentServiceScope>
  >(new Map());
  const platformEnvironmentIds = yield* Ref.make<ReadonlySet<EnvironmentId>>(new Set());
  const persistedEnvironmentIds = yield* Ref.make<ReadonlySet<EnvironmentId>>(
    new Set(initialEntries.keys()),
  );
  interface LeaseLock {
    readonly semaphore: Semaphore.Semaphore;
    readonly users: number;
  }

  const leaseLocks = yield* Ref.make<ReadonlyMap<EnvironmentId, LeaseLock>>(new Map());
  const leaseLocksGuard = yield* Semaphore.make(1);
  const started = yield* Ref.make(false);

  const withLeaseLock = <A, E, R>(
    environmentId: EnvironmentId,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      leaseLocksGuard.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(leaseLocks);
          const existing = current.get(environmentId);
          if (existing !== undefined) {
            yield* Ref.set(
              leaseLocks,
              new Map(current).set(environmentId, {
                semaphore: existing.semaphore,
                users: existing.users + 1,
              }),
            );
            return existing.semaphore;
          }
          const semaphore = yield* Semaphore.make(1);
          yield* Ref.set(leaseLocks, new Map(current).set(environmentId, { semaphore, users: 1 }));
          return semaphore;
        }),
      ),
      (semaphore) => semaphore.withPermits(1)(effect),
      (semaphore) =>
        leaseLocksGuard.withPermits(1)(
          Ref.update(leaseLocks, (current) => {
            const existing = current.get(environmentId);
            if (existing === undefined || existing.semaphore !== semaphore) {
              return current;
            }
            const next = new Map(current);
            if (existing.users === 1) {
              next.delete(environmentId);
            } else {
              next.set(environmentId, {
                semaphore,
                users: existing.users - 1,
              });
            }
            return next;
          }),
        ),
    ).pipe(Effect.withSpan("EnvironmentRegistry.withLeaseLock"));

  const getEntry = Effect.fn("EnvironmentRegistry.getEntry")(function* (
    environmentId: EnvironmentId,
  ) {
    const entry = (yield* SubscriptionRef.get(entries)).get(environmentId);
    if (entry === undefined) {
      return yield* new EnvironmentNotRegisteredError({
        environmentId,
      });
    }
    return entry;
  });

  /**
   * Drops what session mode remembers for an environment, and with `forgetKey` its remembered
   * server key, so adding it again starts from a first use. The key goes only when the computer
   * itself leaves this device: that is how a server whose identity was reset on purpose is
   * accepted again (remove it and add it back). A computer that stays saved keeps its key, so
   * signing out of T3 Connect and back in can add its T3 Connect route again under rule K.
   * `forgetPin` also drops its enrollment pin; only the user's own Remove asks for that.
   */
  const forgetSessionMode = (
    environmentId: EnvironmentId,
    { forgetKey, forgetPin = false }: { readonly forgetKey: boolean; readonly forgetPin?: boolean },
  ) =>
    Option.isNone(e2e)
      ? Effect.void
      : Effect.sync(() => e2e.value.sessionMode.forget(environmentId)).pipe(
          Effect.andThen(
            Effect.tryPromise(async () => {
              if (forgetKey) await e2e.value.platform.trust.forgetServerKey(environmentId);
              if (forgetPin) await e2e.value.platform.trust.removePin(environmentId);
              // The choice to connect without encryption was made on the route that left.
              await e2e.value.platform.trust.clearPlaintextChoice(environmentId);
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Could not forget the environment's remembered key.", {
              environmentId,
              error,
            }),
          ),
          // An introduction kept for it takes effect again.
          Effect.andThen(refreshIntroductions(introductionServices)),
        );

  const removedScopes = new WeakSet<Scope.Closeable>();
  const closeServiceScope = Effect.fn("EnvironmentRegistry.closeServiceScope")(function* (
    environmentId: EnvironmentId,
    removed = false,
  ) {
    const lease = (yield* SubscriptionRef.get(serviceScopes)).get(environmentId);
    if (lease === undefined) {
      return;
    }
    if (removed) removedScopes.add(lease.scope);
    yield* SubscriptionRef.update(serviceScopes, (current) => {
      const next = new Map(current);
      next.delete(environmentId);
      return next;
    });
    yield* Scope.close(lease.scope, Exit.void);
  });

  const createServiceScope = Effect.fn("EnvironmentRegistry.createServiceScope")(
    (entry: ConnectionCatalogEntry) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const environmentId = entry.target.environmentId;
          const scope = yield* Scope.fork(registryScope);
          // Only a restarting platform backend is parked. A saved computer with a
          // missing profile can still connect over another route or report the loss.
          const platformOffline =
            entry.target._tag === "BearerConnectionTarget" &&
            Option.isNone(entry.profile) &&
            (yield* Ref.get(platformEnvironmentIds)).has(environmentId);
          const supervisor = yield* EnvironmentSupervisor.make(entry, {
            initiallyDesired:
              entry.enabled && entry.unsupportedReason === undefined && !platformOffline,
            isRemoved: () => removedScopes.has(scope),
            learnRoutes: (input) => learnRoutes({ environmentId, ...input }),
            learnIntroductions: (input) =>
              SubscriptionRef.get(entries).pipe(
                Effect.flatMap((current) =>
                  learnIntroductions(
                    introductionServices,
                    {
                      environmentId,
                      label: current.get(environmentId)?.target.label ?? entry.target.label,
                      labelOf: (id) => current.get(id)?.target.label,
                    },
                    input,
                  ),
                ),
              ),
          }).pipe(
            Effect.provideService(Connectivity.Connectivity, connectivity),
            Effect.provideService(ConnectionDriver.ConnectionDriver, driver),
            Effect.provideService(ConnectionWakeups.ConnectionWakeups, wakeups),
            Effect.provideService(ConnectionTimings, timings),
            Scope.provide(scope),
            Effect.onError(() => Scope.close(scope, Exit.void)),
          );
          yield* SubscriptionRef.update(serviceScopes, (current) => {
            const next = new Map(current);
            next.set(environmentId, { entry, supervisor, scope });
            return next;
          });
          yield* SubscriptionRef.changes(supervisor.state).pipe(
            Stream.runForEach((state) =>
              state.phase === "blocked" && state.lastFailure?.reason === "unsupported"
                ? setCompatibility(environmentId, state.lastFailure).pipe(
                    Effect.catch((error) =>
                      Effect.logWarning("Could not disable an unsupported environment.", {
                        environmentId,
                        error,
                      }),
                    ),
                  )
                : Effect.void,
            ),
            Effect.forkIn(scope),
          );
          return supervisor;
        }),
      ),
  );

  const acquireSupervisor = Effect.fn("EnvironmentRegistry.acquireSupervisor")(function* (
    environmentId: EnvironmentId,
  ) {
    return yield* withLeaseLock(
      environmentId,
      Effect.gen(function* () {
        const entry = yield* getEntry(environmentId);
        const existing = (yield* SubscriptionRef.get(serviceScopes)).get(environmentId);
        if (existing !== undefined) {
          if (Equal.equals(existing.entry, entry)) {
            return existing.supervisor;
          }
          yield* closeServiceScope(environmentId);
        }
        return yield* createServiceScope(entry);
      }),
    );
  });

  const run: EnvironmentRegistry["Service"]["run"] = Effect.fn("EnvironmentRegistry.run")(
    function* <A, E, R>(environmentId: EnvironmentId, effect: Effect.Effect<A, E, R>) {
      const supervisor = yield* acquireSupervisor(environmentId);
      return yield* Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisor,
      );
    },
  );

  const runStream: EnvironmentRegistry["Service"]["runStream"] = <A, E, R>(
    environmentId: EnvironmentId,
    stream: Stream.Stream<A, E, R>,
  ) =>
    Stream.unwrap(
      acquireSupervisor(environmentId).pipe(
        Effect.map((supervisor) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        ),
      ),
    );

  const followStream: EnvironmentRegistry["Service"]["followStream"] = <A, E, R>(
    environmentId: EnvironmentId,
    stream: Stream.Stream<A, E, R>,
  ) =>
    // Start a saved environment on demand. A missing one can still be registered later.
    Stream.unwrap(
      acquireSupervisor(environmentId).pipe(
        Effect.ignore,
        Effect.as(SubscriptionRef.changes(serviceScopes)),
      ),
    ).pipe(
      Stream.map((current) => current.get(environmentId)),
      // Re-pairing can replace the supervisor without changing the catalog details.
      Stream.changesWith((previous, current) => previous?.supervisor === current?.supervisor),
      Stream.switchMap((lease) => {
        if (lease === undefined) return Stream.empty;
        return Stream.provideService(
          stream,
          EnvironmentSupervisor.EnvironmentSupervisor,
          lease.supervisor,
        ).pipe(
          // RPC shutdown can interrupt the old stream before switchMap sees the change.
          // End just that inner stream so the consumer keeps following replacements.
          Stream.catchCauseIf(
            (cause) => lease.scope.state._tag === "Closed" && Cause.hasInterruptsOnly(cause),
            () => Stream.empty,
          ),
        );
      }),
    );

  const start = Effect.gen(function* () {
    if (yield* Ref.getAndSet(started, true)) {
      return;
    }
    if (Option.isSome(platformSource)) {
      yield* platformSource.value.registrations.pipe(
        Stream.runForEach(reconcilePlatform),
        Effect.ensuring(settle("platform")),
        Effect.forkIn(registryScope),
      );
    }
    if (Option.isNone(savedAtStart)) yield* restoreSaved.pipe(Effect.forkIn(registryScope));
    yield* Effect.forEach(
      initialEntries.keys(),
      (environmentId) =>
        acquireSupervisor(environmentId).pipe(
          Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }),
        ),
      {
        concurrency: "unbounded",
        discard: true,
      },
    );
  }).pipe(Effect.withSpan("EnvironmentRegistry.start"));

  const installEntryLocked = Effect.fn("EnvironmentRegistry.installEntryLocked")(function* (
    entry: ConnectionCatalogEntry,
    options?: { readonly retainEquivalentRuntime?: boolean },
  ) {
    const target = entry.target;
    const previous = (yield* SubscriptionRef.get(entries)).get(target.environmentId);
    const existingScope = (yield* SubscriptionRef.get(serviceScopes)).get(target.environmentId);
    if (
      options?.retainEquivalentRuntime === true &&
      previous !== undefined &&
      Equal.equals(previous, entry) &&
      existingScope !== undefined &&
      Equal.equals(existingScope.entry, entry)
    ) {
      return;
    }

    yield* closeServiceScope(target.environmentId);
    yield* SubscriptionRef.update(entries, (current) => {
      const next = new Map(current);
      next.set(target.environmentId, entry);
      return next;
    });
    yield* createServiceScope(entry);
  });

  /** Update the entry and its lease together. Acquiring a mismatched lease would restart it. */
  const updateEntryLocked = Effect.fnUntraced(function* (entry: ConnectionCatalogEntry) {
    const id = entry.target.environmentId;
    const lease = (yield* SubscriptionRef.get(serviceScopes)).get(id);
    if (lease !== undefined) {
      yield* SubscriptionRef.update(serviceScopes, (current) =>
        new Map(current).set(id, { ...lease, entry }),
      );
    }
    yield* SubscriptionRef.update(entries, (current) => new Map(current).set(id, entry));
    yield* lease?.supervisor.updateEntry?.(entry) ?? Effect.void;
  });

  const refreshSaved = Effect.fn("EnvironmentRegistry.refreshSaved")(function* (
    signedIn?: ReadonlySet<EnvironmentId>,
  ) {
    yield* Effect.forEach(
      new Set((yield* storage.list).map((target) => target.environmentId)),
      (environmentId) =>
        withLeaseLock(
          environmentId,
          Effect.gen(function* () {
            if ((yield* Ref.get(platformEnvironmentIds)).has(environmentId)) return;
            const current = (yield* SubscriptionRef.get(entries)).get(environmentId);
            if (current && !signedIn) return;
            // Read under the lock: this window saves under it too, so this is never older
            // than what runs here, and a computer removed meanwhile is gone from it.
            const entry = yield* loadSavedEntry(environmentId);
            if (!entry) return;
            if (!current) {
              yield* Ref.update(persistedEnvironmentIds, (ids) => new Set(ids).add(environmentId));
              yield* installEntryLocked(entry);
              return;
            }
            // Keep local enablement and compatibility decisions. Only the
            // confirmed removal notification can close another window's lease.
            const { entry: next, addressesChanged } = withRoutes(current, connectionRoutes(entry));
            if (!Equal.equals(current, next)) yield* updateEntryLocked(next);
            if (!next.enabled) return;
            const lease = (yield* SubscriptionRef.get(serviceScopes)).get(environmentId);
            if (!lease) return;
            // An incompatible server had its connection switched off; this may be another one.
            if (current.unsupportedReason !== undefined) {
              if (addressesChanged) yield* lease.supervisor.connect;
              return;
            }
            if (addressesChanged) {
              const { phase } = yield* SubscriptionRef.get(lease.supervisor.state);
              if (phase !== "connected" && phase !== "available") yield* lease.supervisor.retryNow;
            } else if (
              signedIn?.has(environmentId) ||
              (yield* SubscriptionRef.get(lease.supervisor.state)).phase === "blocked"
            ) {
              // An attempt under way may still be refused with the old sign-in. A computer that
              // waits for its owner gets one try too: a renewed pairing can look the same here.
              yield* SubscriptionRef.changes(lease.supervisor.state).pipe(
                Stream.filter((state) => state.phase !== "connecting"),
                Stream.runHead,
                Effect.flatMap((state) =>
                  Option.isSome(state) && state.value.phase === "blocked"
                    ? lease.supervisor.retryNow
                    : Effect.void,
                ),
                Effect.forkIn(lease.scope),
              );
            }
          }),
        ),
      { concurrency: "unbounded", discard: true },
    );
  });
  const restoreSaved = refreshSaved().pipe(
    Effect.retry(SAVED_LIST_RETRY),
    Effect.andThen(settle("saved")),
  );

  const forgetRoutingTrust = (
    environmentId: EnvironmentId,
    operation: "register-connection" | "set-connection-routes",
  ) =>
    githubRoutingPermissions.forget(environmentId).pipe(
      Effect.mapError(
        (error) =>
          new Persistence.ConnectionPersistenceError({
            operation,
            message: error.message,
          }),
      ),
    );

  const persistedRoutes = (entry: ConnectionCatalogEntry) =>
    connectionRoutes(entry).map((route) => route.target as PersistedConnectionTarget);

  /**
   * The entry after its routes change. GitHub trust and an unsupported
   * verdict both belong to the saved addresses: a changed set may reach a
   * different server, so both are dropped and the next connection decides.
   * Reordering keeps the same addresses, so both stay.
   */
  const withRoutes = (previous: ConnectionCatalogEntry, routes: ReadonlyArray<ConnectionRoute>) => {
    const next = entryWithRoutes(previous, routes);
    if (gitHubRoutingConnectionKey(previous) === gitHubRoutingConnectionKey(next)) {
      return { entry: next, addressesChanged: false };
    }
    const { unsupportedReason: _reason, serverUpdateRequired: _update, ...rest } = next;
    return { entry: rest, addressesChanged: true };
  };

  const withoutLabels = (entry: ConnectionCatalogEntry) =>
    connectionRoutes(entry).map(({ target, profile }) => ({
      target: { ...target, label: "" },
      profile: Option.map(profile, (value) => ({ ...value, label: "" })),
    }));

  const register = Effect.fn("EnvironmentRegistry.register")(function* (
    registration: ConnectionRegistration,
    onlyIfCurrent?: ConnectionCatalogEntry,
  ) {
    const registered = connectionRegistrationCatalogEntry(registration);
    const environmentId = registered.target.environmentId;
    // Every way a T3 Connect route gets saved, for a new or a saved computer, passes here:
    // rule K (introductions.ts).
    const relayAddition = registration._tag === "RelayConnectionRegistration";
    const locked = withLeaseLock(
      environmentId,
      Effect.gen(function* () {
        if ((yield* Ref.get(platformEnvironmentIds)).has(environmentId)) {
          return false;
        }
        if (relayAddition) {
          yield* admitRelayAddition(
            introductionServices.e2e,
            yield* SubscriptionRef.get(entries),
            environmentId,
          );
        }
        // A new route joins the environment's saved routes. Registering one it
        // already has (the same id, or a pairing to the same address) replaces
        // it in place. Editing keeps the disabled state.
        const previous = (yield* SubscriptionRef.get(entries)).get(environmentId);
        if (onlyIfCurrent !== undefined) {
          if (
            previous !== onlyIfCurrent ||
            !previous.enabled ||
            registration._tag !== "BearerConnectionRegistration"
          )
            return false;
          const route = findRouteToSameAddress(connectionRoutes(previous), registered);
          const profile = route && Option.getOrNull(route.profile);
          if (
            route?.target._tag !== "BearerConnectionTarget" ||
            profile?._tag !== "BearerConnectionProfile" ||
            profile.learned ||
            profile.authorization
          )
            return false;
          yield* registrations.register(
            new BearerConnectionRegistration({
              target: route.target,
              profile,
              credential: registration.credential,
            }),
            persistedRoutes(previous),
          );
          yield* installEntryLocked({ ...previous });
          return true;
        }
        let entry = registered;
        if (previous !== undefined) {
          const route: ConnectionRoute = { target: registered.target, profile: registered.profile };
          const existing = connectionRoutes(previous);
          const sameAddress = findRouteToSameAddress(existing, route);
          const routes = existing.filter(
            (existing) =>
              existing !== sameAddress ||
              connectionRouteId(existing.target) === connectionRouteId(route.target),
          );
          const next = withRoutes(previous, upsertRoute(routes, route));
          if (next.addressesChanged) {
            yield* forgetRoutingTrust(environmentId, "register-connection");
          }
          entry = next.entry;
        }
        // A name change can arrive through the same command as a re-pair.
        // A replacement credential must still open a fresh session, and so must
        // a computer that is not connected: adding it again is asking to try.
        const lease = (yield* SubscriptionRef.get(serviceScopes)).get(environmentId);
        const rename =
          previous !== undefined &&
          lease !== undefined &&
          (yield* SubscriptionRef.get(lease.supervisor.state)).phase === "connected" &&
          !Equal.equals(previous, entry) &&
          Equal.equals(withoutLabels(previous), withoutLabels(entry)) &&
          (registration._tag !== "BearerConnectionRegistration" ||
            (yield* credentials.get(registration.target.connectionId).pipe(
              Effect.map(
                (stored) =>
                  Option.isSome(stored) && Equal.equals(stored.value, registration.credential),
              ),
              Effect.orElseSucceed(() => false),
            )));
        yield* registrations.register(registration, persistedRoutes(entry));
        yield* Ref.update(persistedEnvironmentIds, (current) =>
          new Set(current).add(environmentId),
        );
        if (rename) yield* updateEntryLocked(entry);
        else yield* installEntryLocked(entry);
        return true;
      }),
    );
    if (!relayAddition) return yield* locked;
    // A local computer the platform has not reconciled yet still counts as saved. The wait is
    // bounded: callers run one at a time, so a lookup that never finishes must not hold them.
    const settled = yield* SubscriptionRef.changes(platformSettled).pipe(
      Stream.filter((done) => done),
      Stream.runHead,
      Effect.timeoutOption(PLATFORM_SETTLE_WAIT),
    );
    if (Option.isNone(settled)) {
      return yield* startingUpRefusal(introductionServices.e2e, environmentId);
    }
    return yield* relayAdmission.withPermits(1)(locked);
  });

  /** Writes a new route list for a user-saved environment and restarts its connection. */
  const replaceRoutesLocked = Effect.fn("EnvironmentRegistry.replaceRoutesLocked")(function* (
    previous: ConnectionCatalogEntry,
    routes: ReadonlyArray<ConnectionRoute>,
  ) {
    const environmentId = previous.target.environmentId;
    const next = withRoutes(previous, routes);
    if (next.addressesChanged) {
      yield* forgetRoutingTrust(environmentId, "set-connection-routes");
    }
    yield* registrations.setRoutes(environmentId, persistedRoutes(next.entry));
    yield* installEntryLocked(next.entry);
  });

  const userEntry = Effect.fn("EnvironmentRegistry.userEntry")(function* (
    environmentId: EnvironmentId,
  ) {
    if ((yield* Ref.get(platformEnvironmentIds)).has(environmentId)) {
      return yield* new PlatformEnvironmentRemovalError({ environmentId });
    }
    return yield* getEntry(environmentId);
  });

  const installPlatformRegistration = Effect.fn("EnvironmentRegistry.installPlatformRegistration")(
    function* (registration: PlatformConnectionRegistration) {
      const registered = connectionRegistrationCatalogEntry(registration);
      const target = registered.target;
      yield* withLeaseLock(
        target.environmentId,
        Effect.gen(function* () {
          const previous = (yield* SubscriptionRef.get(entries)).get(target.environmentId);
          const entry: ConnectionCatalogEntry =
            previous?.unsupportedReason !== undefined &&
            gitHubRoutingConnectionKey(previous) === gitHubRoutingConnectionKey(registered)
              ? { ...registered, ...unsupportedState(previous) }
              : registered;
          const persisted = (yield* Ref.get(persistedEnvironmentIds)).has(target.environmentId);
          if (
            persisted ||
            (previous !== undefined &&
              gitHubRoutingConnectionKey(previous) !== gitHubRoutingConnectionKey(entry))
          ) {
            const revoked = yield* githubRoutingPermissions.forget(target.environmentId).pipe(
              Effect.tapError((error) =>
                Effect.logWarning(
                  "Could not clear GitHub routing permission for a platform environment.",
                  {
                    environmentId: target.environmentId,
                    error,
                  },
                ),
              ),
              Effect.exit,
            );
            if (Exit.isFailure(revoked)) return;
          }
          yield* Ref.update(platformEnvironmentIds, (current) => {
            const next = new Set(current);
            next.add(target.environmentId);
            return next;
          });

          // Secondary desktop-local backends (e.g. a parallel WSL backend) live
          // on their own loopback origin, so they authenticate with a bearer
          // token instead of the primary's same-origin cookie. Stash it where
          // the resolver's bearer broker looks it up.
          let bearerReplaced = false;
          if (registration._tag === "OfflinePlatformRegistration") {
            // The backend has left its previous address; drop the cached bearer so
            // nothing can send it to an abandoned loopback port while it restarts.
            yield* credentials.remove(registration.target.connectionId).pipe(Effect.ignore);
          } else if (registration._tag === "BearerConnectionRegistration") {
            const stored = yield* credentials
              .get(registration.target.connectionId)
              .pipe(Effect.orElseSucceed(() => Option.none<ConnectionCredential>()));
            const changed =
              Option.isSome(stored) && !Equal.equals(stored.value, registration.credential);
            // Only a bearer that was actually stored can be retried with; a
            // failed write leaves the rejected one in place.
            bearerReplaced = yield* credentials
              .put(registration.target.connectionId, registration.credential)
              .pipe(
                Effect.as(changed),
                Effect.catch((error) =>
                  Effect.logWarning("Could not store the platform bearer credential.", {
                    environmentId: target.environmentId,
                    error,
                  }).pipe(Effect.as(false)),
                ),
              );
          }

          if (persisted) {
            yield* registrations.remove(target.environmentId).pipe(
              Effect.tap(() =>
                Ref.update(persistedEnvironmentIds, (current) => {
                  const next = new Set(current);
                  next.delete(target.environmentId);
                  return next;
                }),
              ),
              Effect.catch((error) =>
                Effect.logWarning(
                  "Could not remove a persisted registration shadowed by a platform environment.",
                  {
                    environmentId: target.environmentId,
                    error,
                  },
                ),
              ),
            );
          }

          yield* installEntryLocked(entry, { retainEquivalentRuntime: true });

          // Reported anew under the same address: it answers now, also when tries made while it
          // was starting have the next one far off.
          if (registration._tag === "PrimaryConnectionRegistration") {
            const scope = (yield* SubscriptionRef.get(serviceScopes)).get(target.environmentId);
            if (
              scope !== undefined &&
              (yield* SubscriptionRef.get(scope.supervisor.state)).phase === "backoff"
            ) {
              yield* scope.supervisor.retryNow;
            }
          }

          // The catalog entry carries no credential, so a fresh bearer keeps
          // the equivalent runtime. Anything not yet connected may be using the
          // old bearer: an attempt in flight would fail with it and then wait
          // blocked for a manual retry. Retry with the new one instead. A
          // connected session keeps its socket, but the server revoked the old
          // bearer, so its HTTP requests (such as the session's scopes) move to
          // the new one.
          if (bearerReplaced && registration._tag === "BearerConnectionRegistration") {
            const scope = (yield* SubscriptionRef.get(serviceScopes)).get(target.environmentId);
            if (scope !== undefined) {
              const state = yield* SubscriptionRef.get(scope.supervisor.state);
              if (
                state.phase === "connecting" ||
                state.phase === "backoff" ||
                (state.phase === "blocked" &&
                  state.lastFailure?._tag === "ConnectionBlockedError" &&
                  state.lastFailure.reason === "authentication")
              ) {
                yield* scope.supervisor.retryNow;
              } else if (state.phase === "connected") {
                const token = registration.credential.token;
                yield* SubscriptionRef.updateSome(scope.supervisor.prepared, (current) =>
                  Option.isSome(current) &&
                  current.value.target._tag === "BearerConnectionTarget" &&
                  credentialConnectionId(current.value.target.connectionId) ===
                    registration.target.connectionId &&
                  current.value.httpAuthorization?._tag === "Bearer" &&
                  current.value.httpAuthorization.token !== token
                    ? Option.some(
                        Option.some({
                          ...current.value,
                          httpAuthorization: { _tag: "Bearer", token },
                        }),
                      )
                    : Option.none(),
                );
              }
            }
          }
        }),
      );
    },
  );

  // Tear down a platform-managed environment that the host no longer reports
  // (e.g. the user turned the parallel WSL backend off). Platform environments
  // bypass the user-facing `remove` guard since they are reconciled from the
  // bootstrap rather than removed by hand.
  const removePlatformEnvironment = Effect.fn("EnvironmentRegistry.removePlatformEnvironment")(
    function* (environmentId: EnvironmentId) {
      yield* withLeaseLock(
        environmentId,
        Effect.gen(function* () {
          const entry = (yield* SubscriptionRef.get(entries)).get(environmentId);
          const revoked = yield* githubRoutingPermissions.forget(environmentId).pipe(
            Effect.tapError((error) =>
              Effect.logWarning(
                "Could not clear GitHub routing permission after platform removal.",
                {
                  environmentId,
                  error,
                },
              ),
            ),
            Effect.exit,
          );
          if (Exit.isFailure(revoked)) return;
          yield* Ref.update(platformEnvironmentIds, (current) => {
            const next = new Set(current);
            next.delete(environmentId);
            return next;
          });
          yield* closeServiceScope(environmentId, true);
          yield* forgetSessionMode(environmentId, { forgetKey: true });
          // What it vouched for leaves with it, as for a user-saved computer.
          yield* forgetIntroductions(introductionServices, environmentId);
          yield* SubscriptionRef.update(entries, (current) => {
            const next = new Map(current);
            next.delete(environmentId);
            return next;
          });
          if (entry !== undefined && entry.target._tag === "BearerConnectionTarget") {
            yield* credentials.remove(entry.target.connectionId).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not clear the platform bearer credential.", {
                  environmentId,
                  error,
                }),
              ),
            );
          }
          yield* Effect.all(
            [
              cache.clear(environmentId).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("Could not clear cached environment data after removal.", {
                    environmentId,
                    error,
                  }),
                ),
              ),
              ownedDataCleanup.clear(environmentId),
            ],
            { concurrency: "unbounded", discard: true },
          );
        }),
      );
    },
  );

  const registerPlatform = Effect.fn("EnvironmentRegistry.registerPlatform")(function* (
    registration: PrimaryConnectionRegistration,
  ) {
    yield* installPlatformRegistration(registration);
  });

  // Reconcile the full set of platform-managed environments against what the
  // host currently reports: add/refresh the desired ones and tear down any
  // platform environment that disappeared (WSL toggled off, distro switched).
  const reconcilePlatform = Effect.fn("EnvironmentRegistry.reconcilePlatform")(function* (
    platformRegistrations: ReadonlyArray<PlatformConnectionRegistration>,
  ) {
    const desiredIds = new Set(
      platformRegistrations.map((registration) => registration.target.environmentId),
    );
    const currentPlatformIds = yield* Ref.get(platformEnvironmentIds);
    // Each environment owns its lease; another backend's teardown must not gate the primary.
    yield* Effect.all(
      [
        ...platformRegistrations.map(installPlatformRegistration),
        ...[...currentPlatformIds]
          .filter((environmentId) => !desiredIds.has(environmentId))
          .map(removePlatformEnvironment),
      ],
      { concurrency: "unbounded", discard: true },
    );
    yield* settle("platform");
  });

  const closeRemoved = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    yield* Ref.update(persistedEnvironmentIds, (current) => {
      const next = new Set(current);
      next.delete(environmentId);
      return next;
    });
    yield* closeServiceScope(environmentId, true);
    // Frees its pseudo-origin label and fails requests still waiting for its session.
    if (Option.isSome(e2e)) e2e.value.sessions.forget(environmentId);
  });
  const dropEntry = (environmentId: EnvironmentId) =>
    SubscriptionRef.update(entries, (current) => {
      const next = new Map(current);
      next.delete(environmentId);
      return next;
    });

  if (storage.changedElsewhere) {
    yield* storage.changedElsewhere.pipe(
      Stream.runForEach((signedIn) => refreshSaved(signedIn).pipe(Effect.ignore)),
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  // Only the window that removed the computer changes storage. Close this window's
  // connection under the same lock as a registration, rechecking for a newer pairing.
  if (storage.removedElsewhere) {
    yield* storage.removedElsewhere.pipe(
      Stream.runForEach((environmentId) =>
        withLeaseLock(
          environmentId,
          Effect.gen(function* () {
            if (
              (yield* Ref.get(platformEnvironmentIds)).has(environmentId) ||
              !(yield* Ref.get(persistedEnvironmentIds)).has(environmentId)
            )
              return;
            if ((yield* storage.list).some((target) => target.environmentId === environmentId))
              return;
            yield* closeRemoved(environmentId);
            yield* dropEntry(environmentId);
          }).pipe(Effect.ignore),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  /** Forgets a user-saved environment. Callers hold its lease lock. */
  const removeLocked = Effect.fn("EnvironmentRegistry.removeLocked")(function* (
    environmentId: EnvironmentId,
    { forgetPin = false }: { readonly forgetPin?: boolean } = {},
  ) {
    if ((yield* Ref.get(platformEnvironmentIds)).has(environmentId)) {
      return yield* new PlatformEnvironmentRemovalError({
        environmentId,
      });
    }
    const entry = yield* getEntry(environmentId);

    yield* githubRoutingPermissions.forget(environmentId);
    yield* registrations.remove(environmentId);
    yield* closeRemoved(environmentId);
    yield* forgetSessionMode(environmentId, { forgetKey: true, forgetPin });
    // What it vouched for leaves with it.
    yield* forgetIntroductions(introductionServices, environmentId);
    yield* dropEntry(environmentId);
    yield* Effect.all(
      [
        cache.clear(environmentId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not clear cached environment data after removal.", {
              environmentId,
              error,
            }),
          ),
        ),
        ownedDataCleanup.clear(environmentId),
      ],
      { concurrency: "unbounded", discard: true },
    );

    for (const route of connectionRoutes(entry)) {
      const profile = Option.getOrNull(route.profile);
      if (profile !== null && isSshConnectionProfile(profile)) {
        yield* disconnectSsh(environmentId, profile);
      }
    }
  });

  const remove = Effect.fn("EnvironmentRegistry.remove")(function* (
    environmentId: EnvironmentId,
    options?: { readonly forgetPin?: boolean },
  ) {
    return yield* withLeaseLock(environmentId, removeLocked(environmentId, options));
  });

  const disconnectSsh = (environmentId: EnvironmentId, profile: SshConnectionProfile) =>
    ssh.disconnect(profile.target).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Could not disconnect the managed SSH environment.", {
          environmentId,
          error,
        }),
      ),
      Effect.ignore,
    );

  // Plain HTTP routes are unusable from an HTTPS page, which blocks mixed content.
  const page = (globalThis as { readonly location?: { readonly protocol: string } }).location;
  const allowInsecureRoutes = page?.protocol !== "https:";

  /**
   * Saves the direct addresses a connected server reports as learned routes,
   * replacing learned routes it no longer reports. Routes the user saved are
   * never changed. Learned routes reuse the active route's credential, so they
   * do not revoke GitHub routing trust the way a newly paired address does.
   */
  const learnRoutes = Effect.fn("EnvironmentRegistry.learnRoutes")(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly activeRoute: ConnectionRoute;
    readonly reported: ReadonlyArray<ReportedEndpoint>;
    readonly encrypted: boolean;
  }) {
    return yield* withLeaseLock(
      input.environmentId,
      Effect.gen(function* () {
        if ((yield* Ref.get(platformEnvironmentIds)).has(input.environmentId)) {
          return Option.none<ConnectionCatalogEntry>();
        }
        const entry = (yield* SubscriptionRef.get(entries)).get(input.environmentId);
        if (entry === undefined) return Option.none<ConnectionCatalogEntry>();
        const routes = mergeLearnedRoutes({
          entry,
          activeRoute: input.activeRoute,
          reported: input.reported,
          allowInsecure: allowInsecureRoutes,
          encrypted: input.encrypted,
        });
        if (routes === null) return Option.none<ConnectionCatalogEntry>();
        const next = entryWithRoutes(entry, routes);
        // Save new learned profiles and any whose Tailscale mark changed. A
        // learned route owns its profile; the credential stays with the route
        // it borrows from.
        const previousProfiles = new Map(
          connectionRoutes(entry).map((route) => [
            connectionRouteId(route.target),
            Option.getOrNull(route.profile),
          ]),
        );
        const changedProfiles: ConnectionProfile[] = [];
        for (const route of routes) {
          const profile = Option.getOrNull(route.profile);
          if (
            profile === null ||
            previousProfiles.get(connectionRouteId(route.target)) === profile
          ) {
            continue;
          }
          changedProfiles.push(profile);
        }
        yield* Persistence.saveLearnedRoutes(
          registrations,
          profiles,
          input.environmentId,
          persistedRoutes(next),
          changedProfiles,
        );
        yield* updateEntryLocked(next);
        return Option.some(next);
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not save routes learned from the environment.", {
          environmentId: input.environmentId,
          error,
        }).pipe(Effect.as(Option.none<ConnectionCatalogEntry>())),
      ),
    );
  });

  const removeRoute = Effect.fn("EnvironmentRegistry.removeRoute")(function* (
    environmentId: EnvironmentId,
    routeId: string,
  ) {
    // One lock for the whole decision: a route registered between "this was
    // the last route" and the removal must not be deleted with it.
    yield* withLeaseLock(
      environmentId,
      Effect.gen(function* () {
        const entry = yield* userEntry(environmentId);
        const routes = connectionRoutes(entry);
        const route = routes.find((candidate) => connectionRouteId(candidate.target) === routeId);
        if (route === undefined) return;
        const remaining = routesAfterRemoving(routes, routeId);
        if (remaining.length === 0) return yield* removeLocked(environmentId);
        yield* replaceRoutesLocked(entry, remaining);
        // Session mode belongs to the T3 Connect route; the computer stays, so its key does too.
        if (route.target._tag === "RelayConnectionTarget")
          yield* forgetSessionMode(environmentId, { forgetKey: false });
        const profile = Option.getOrNull(route.profile);
        if (profile !== null && isSshConnectionProfile(profile)) {
          yield* disconnectSsh(environmentId, profile);
        }
      }),
    );
  });

  const reorderRoutes = Effect.fn("EnvironmentRegistry.reorderRoutes")(function* (
    environmentId: EnvironmentId,
    routeIds: ReadonlyArray<string>,
  ) {
    yield* withLeaseLock(
      environmentId,
      Effect.gen(function* () {
        const entry = yield* userEntry(environmentId);
        const routes = connectionRoutes(entry);
        const byId = new Map(routes.map((route) => [connectionRouteId(route.target), route]));
        const reordered = routeIds.flatMap((id) => byId.get(id) ?? []);
        if (reordered.length !== routes.length || new Set(routeIds).size !== routes.length) {
          return yield* new ConnectionBlockedError({
            reason: "configuration",
            detail: "The route order must list every saved route once.",
          });
        }
        if (reordered.every((route, index) => route === routes[index])) return;
        yield* replaceRoutesLocked(entry, reordered);
      }),
    );
  });

  const removeRelayEnvironments = Effect.fn("EnvironmentRegistry.removeRelayEnvironments")(
    function* () {
      const relayEnvironmentIds = [...(yield* SubscriptionRef.get(entries)).values()]
        .filter((entry) =>
          connectionRoutes(entry).some((route) => route.target._tag === "RelayConnectionTarget"),
        )
        .map((entry) => entry.target.environmentId);

      yield* Effect.forEach(
        relayEnvironmentIds,
        (environmentId) =>
          removeRoute(environmentId, RELAY_ROUTE_ID).pipe(
            Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }),
          ),
        {
          concurrency: "unbounded",
          discard: true,
        },
      );
    },
  );

  const retryNow = (environmentId: EnvironmentId) =>
    acquireSupervisor(environmentId).pipe(
      Effect.flatMap((supervisor) => supervisor.retryNow),
      Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }),
      Effect.withSpan("EnvironmentRegistry.retryNow"),
    );
  const connectWithoutEncryption = Effect.fn("EnvironmentRegistry.connectWithoutEncryption")(
    function* (environmentId: EnvironmentId) {
      if (Option.isNone(e2e)) return;
      const address = e2e.value.sessionMode.address(environmentId);
      const hostPort = address === undefined ? undefined : plaintextChoiceHostPort(address);
      // Nothing was reached, so nothing was offered.
      if (hostPort === undefined) return;
      const chosenAt = DateTime.formatIso(yield* DateTime.now);
      // A store that cannot keep the choice must not put it out of reach: it holds this run.
      yield* rememberPlaintextChoice(e2e.value, environmentId, { hostPort, chosenAt }).pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            "Could not store the choice to connect without encryption; it holds until this app closes.",
            { environmentId, error },
          ),
        ),
      );
      yield* retryNow(environmentId);
    },
  );

  const stopConnectingWithoutEncryption = Effect.fn(
    "EnvironmentRegistry.stopConnectingWithoutEncryption",
  )(function* (environmentId: EnvironmentId) {
    if (Option.isNone(e2e)) return;
    yield* clearPlaintextChoice(e2e.value, environmentId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not clear the choice to connect without encryption.", {
          environmentId,
          error,
        }),
      ),
    );
    yield* acquireSupervisor(environmentId).pipe(
      Effect.flatMap((supervisor) =>
        SubscriptionRef.get(supervisor.state).pipe(
          Effect.flatMap((current) =>
            current.encryption === "none-chosen"
              ? supervisor.disconnect.pipe(Effect.andThen(supervisor.connect))
              : Effect.void,
          ),
        ),
      ),
      Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }),
    );
  });

  const setEnabled = Effect.fn("EnvironmentRegistry.setEnabled")(function* (
    environmentId: EnvironmentId,
    enabled: boolean,
  ) {
    yield* withLeaseLock(
      environmentId,
      Effect.gen(function* () {
        const entry = yield* getEntry(environmentId);
        const retryUnsupported = enabled && entry.unsupportedReason !== undefined;
        if (retryUnsupported && !hasSavedBearerRoute(entry)) {
          return yield* new ConnectionBlockedError({
            reason: "unsupported",
            detail: entry.unsupportedReason,
          });
        }
        if (entry.enabled === enabled && !retryUnsupported) {
          return;
        }
        // Platform-managed environments are reconciled from the host and are
        // never persisted, so only user-saved ones write the flag.
        if (!(yield* Ref.get(platformEnvironmentIds)).has(environmentId)) {
          yield* registrations.setEnabled(environmentId, enabled);
        }
        const { unsupportedReason: _reason, serverUpdateRequired: _update, ...rest } = entry;
        const next: ConnectionCatalogEntry = { ...(retryUnsupported ? rest : entry), enabled };
        // Update the lease in place so the supervisor keeps its generation and
        // durable streams; `installEntryLocked` would tear it down instead.
        const lease = (yield* SubscriptionRef.get(serviceScopes)).get(environmentId);
        if (lease !== undefined) {
          yield* SubscriptionRef.update(serviceScopes, (current) => {
            const nextScopes = new Map(current);
            nextScopes.set(environmentId, { ...lease, entry: next });
            return nextScopes;
          });
        }
        yield* SubscriptionRef.update(entries, (current) => {
          const nextEntries = new Map(current);
          nextEntries.set(environmentId, next);
          return nextEntries;
        });
        if (lease !== undefined) {
          yield* enabled ? lease.supervisor.connect : lease.supervisor.disconnect;
        } else if (enabled) {
          yield* createServiceScope(next);
        }
        // The supervisor only owns the RPC session. A managed SSH backend and
        // its tunnel outlive it, so switching off tears those down as well.
        if (!enabled) {
          for (const route of connectionRoutes(entry)) {
            const profile = Option.getOrNull(route.profile);
            if (profile !== null && isSshConnectionProfile(profile)) {
              yield* disconnectSsh(environmentId, profile);
            }
          }
        }
      }),
    );
  });

  const state = Effect.fn("EnvironmentRegistry.state")(function* (environmentId: EnvironmentId) {
    const supervisor = yield* acquireSupervisor(environmentId);
    return yield* SubscriptionRef.get(supervisor.state);
  });
  const stateChanges = (environmentId: EnvironmentId) =>
    followStream(
      environmentId,
      Stream.unwrap(
        EnvironmentSupervisor.EnvironmentSupervisor.pipe(
          Effect.map((supervisor) => SubscriptionRef.changes(supervisor.state)),
        ),
      ),
    );

  yield* Effect.addFinalizer(() =>
    SubscriptionRef.get(serviceScopes).pipe(
      Effect.flatMap((current) =>
        Effect.forEach(current.values(), (lease) => Scope.close(lease.scope, Exit.void), {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    ),
  );
  yield* connectivity.changes.pipe(
    Stream.runForEach((status) => SubscriptionRef.set(networkStatus, status)),
    Effect.forkScoped,
  );

  const setCompatibility = Effect.fn("EnvironmentRegistry.setCompatibility")(function* (
    environmentId: EnvironmentId,
    error: ConnectionBlockedError | null,
  ) {
    yield* withLeaseLock(
      environmentId,
      Effect.gen(function* () {
        const entry = (yield* SubscriptionRef.get(entries)).get(environmentId);
        if (
          entry === undefined ||
          (entry.unsupportedReason === (error?.message ?? undefined) &&
            entry.serverUpdateRequired === (error?.serverUpdateRequired ?? undefined))
        )
          return;
        const {
          unsupportedReason: _previousReason,
          serverUpdateRequired: _previousUpdateRequired,
          ...rest
        } = entry;
        const next: ConnectionCatalogEntry =
          error === null
            ? rest
            : {
                ...rest,
                unsupportedReason: error.message,
                ...(error.serverUpdateRequired === true ? { serverUpdateRequired: true } : {}),
              };
        const lease = (yield* SubscriptionRef.get(serviceScopes)).get(environmentId);
        if (lease !== undefined) {
          yield* SubscriptionRef.update(serviceScopes, (current) =>
            new Map(current).set(environmentId, { ...lease, entry: next }),
          );
          if (error !== null) yield* lease.supervisor.disconnect;
          else if (next.enabled) yield* lease.supervisor.connect;
        }
        yield* SubscriptionRef.update(entries, (current) =>
          new Map(current).set(environmentId, next),
        );
      }),
    );
  });

  return EnvironmentRegistry.of({
    entries,
    platformSettled,
    networkStatus,
    start,
    register,
    registerPlatform,
    reconcilePlatform,
    remove,
    removeRoute,
    reorderRoutes,
    removeRelayEnvironments,
    retryNow,
    connectWithoutEncryption,
    stopConnectingWithoutEncryption,
    setEnabled,
    setCompatibility,
    state,
    stateChanges,
    run,
    runStream,
    followStream,
  });
});

export const layer = Layer.effect(EnvironmentRegistry, make);
