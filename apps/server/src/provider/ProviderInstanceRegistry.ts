/**
 * ProviderInstanceRegistry — the single Effect service in the new model.
 *
 * Owns a `Map<ProviderInstanceId, ProviderInstance>` produced by running
 * registered driver factories against `ServerSettings.providerInstances`.
 * The registry watches settings; when an instance's launch settings change (or
 * the entry disappears), the registry tears down the affected instance's
 * scope and rebuilds. Labels and badges change on the live instance.
 *
 * What rest-of-server reads from here:
 *   - `getInstance(instanceId)` — for routing turn/session calls.
 *   - `listInstances` — for snapshot aggregation in `ProviderRegistry`.
 *   - `listUnavailable` — `ServerProvider` shadows for instances whose
 *     driver is not registered in this build (rollback / fork tolerance).
 *   - `streamChanges` — coalesced "registry mutated" pings so consumers
 *     can re-pull lists or re-broadcast.
 *
 * The live implementation (`makeProviderInstanceRegistry`, `layer`) also
 * provides its sibling mutator.
 *
 * Materializes every entry in a `ProviderInstanceConfigMap`:
 *
 *   - When the entry's `driver` matches a registered driver, the registry
 *     decodes the opaque `config` envelope through `driver.configSchema`
 *     and calls `driver.create()` inside a fresh child scope. The
 *     resulting `ProviderInstance` is stored keyed by instance id,
 *     alongside its scope so the entry can be torn down independently.
 *   - When the entry's `driver` is unknown to this build (fork, rollback,
 *     in-flight PR branch), the registry emits an `"unavailable"` shadow
 *     `ServerProvider` snapshot instead of failing. This is what makes
 *     downgrades and fork-hopping safe per the
 *     `forward/backward compatibility invariant` in
 *     `packages/contracts/src/providerInstance.ts`.
 *   - When the entry's config fails schema decode, the registry logs and
 *     emits a shadow snapshot with the schema detail — same bucket as an
 *     unknown driver.
 *
 * Unlike the pre-Slice-D layer, the registry now holds mutable state
 * (`Ref`s + `PubSub`) and exposes an internal mutator
 * (`ProviderInstanceRegistryMutator`) whose `reconcile` method diffs a
 * fresh config map against the live state, tearing down removed instances
 * and building new ones without disturbing unaffected instances.
 *
 * Every live instance runs inside its own child `Scope`. The registry's
 * own scope owns all child scopes via finalizers, so closing the registry
 * tears every instance down in reverse order; closing a single instance
 * (via `reconcile` removing it) leaves the rest untouched.
 *
 * @module provider/ProviderInstanceRegistry
 */
import {
  providerInstanceConfigEnabledFlag,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { schemaErrorFields } from "@t3tools/shared/schemaJson";
import * as Cause from "effect/Cause";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { ProviderAdapterOpenSessionError } from "@t3tools/provider-core/server/ProviderAdapter";
import { providerCredentialSettings } from "../settingsSecrets.ts";
import { buildUnavailableProviderSnapshot } from "./unavailableProviderSnapshot.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import type { AnyProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";

export interface ConfiguredProviderInstance extends ProviderInstance {
  readonly hasOpenSessions?: Effect.Effect<boolean>;
  readonly credentialSettings?: Effect.Success<ReturnType<typeof providerCredentialSettings>>;
}

export class ProviderInstanceRegistry extends Context.Service<
  ProviderInstanceRegistry,
  {
    /**
     * Look up one instance by id. Returns `undefined` (not Option) when the
     * id is unknown — callers branch on falsy and emit
     * `ProviderInstanceNotFoundError`.
     */
    readonly getInstance: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ConfiguredProviderInstance | undefined>;
    /**
     * Every available (driver-registered, successfully created) instance,
     * in stable settings-author order.
     */
    readonly listInstances: Effect.Effect<ReadonlyArray<ConfiguredProviderInstance>>;
    /**
     * Wire-shape shadow snapshots for instances whose driver is unknown to
     * this build (or whose config failed to decode). Suitable for merging
     * directly into `ProviderRegistry` output.
     */
    readonly listUnavailable: Effect.Effect<ReadonlyArray<ServerProvider>>;
    /**
     * Push notification stream emitted whenever the registry's contents
     * change — instance added, removed, or rebuilt. The payload is `void`
     * because consumers always want to re-pull `listInstances` /
     * `listUnavailable` together.
     *
     * NOTE: because `Stream.fromPubSub` defers `PubSub.subscribe` until the
     * stream starts running, forking a consumer via
     * `Stream.runForEach(...).pipe(Effect.forkScoped)` races the next
     * publish — the forked fiber may not have subscribed yet when the
     * publish lands. Hot-reload consumers that must not miss a publish
     * should use `subscribeChanges` below instead, which acquires the
     * subscription synchronously in the caller's fiber before the consumer
     * loop is forked.
     */
    readonly streamChanges: Stream.Stream<void>;
    /**
     * Acquire a subscription to the registry's change channel synchronously
     * in the caller's fiber. Returns a `PubSub.Subscription<void>` whose
     * lifetime is scoped to the provided `Scope` (the subscription is
     * released when the scope closes). Consumers typically `yield*` this
     * in the same fiber that forks their consumer loop, then drain with
     * `PubSub.take(subscription)` inside `Effect.forever`. Because the
     * subscription is registered with the PubSub before this `yield*`
     * returns, no subsequent publish can land in a gap.
     *
     * This exists because the `ProviderInstanceRegistry` publishes on a
     * PubSub and `Stream.fromPubSub` defers subscription until the stream
     * starts executing — a consumer that `forkScoped`s the stream
     * consumption can miss a publish that lands in the narrow window
     * between "fiber scheduled" and "fiber starts running".
     */
    readonly subscribeChanges: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;
  }
>()("t3/provider/ProviderInstanceRegistry") {}

/**
 * Live registry entry: the materialized `ProviderInstance` + the fresh
 * child scope its `create` effect ran in + the original `entry` envelope
 * so `reconcile` can cheaply detect "no-op" updates.
 */
interface LiveEntry {
  readonly instance: ConfiguredProviderInstance;
  readonly scope: Scope.Closeable;
  readonly entry: ProviderInstanceConfig;
  readonly updatePresentation: (entry: ProviderInstanceConfig) => Effect.Effect<void>;
  readonly sessions: Ref.Ref<number>;
  readonly retired: Ref.Ref<boolean>;
}

/**
 * Internal state shared between the public registry service and the
 * mutator service. Both services are thin shells around these refs.
 */
interface RegistryState {
  readonly entries: Ref.Ref<ReadonlyMap<ProviderInstanceId, LiveEntry>>;
  readonly unavailable: Ref.Ref<ReadonlyMap<ProviderInstanceId, ServerProvider>>;
  readonly changes: PubSub.PubSub<void>;
}

/**
 * Structural equality on `ProviderInstanceConfig` envelopes. Used by
 * `reconcile` to skip rebuilds when settings arrive unchanged. Config
 * payloads are opaque `unknown` at the envelope layer; `Equal.equals`
 * falls back to structural equality for plain records, which matches how
 * the schema decode output is constructed.
 */
const entryEqual = (a: ProviderInstanceConfig, b: ProviderInstanceConfig): boolean =>
  Equal.equals(a, b);

/**
 * Resolve an entry's enabled state. An explicit false on either the
 * envelope or the raw config blob wins (most restrictive) — old settings
 * files can carry both flags with conflicting values, and a user's disable
 * must never be silently undone. Otherwise the envelope flag wins, then the
 * decoded config's flag (which carries the driver schema's default for
 * built-ins and forks alike), then enabled by default.
 */
const resolveEntryEnabled = (entry: ProviderInstanceConfig, typedConfig: unknown): boolean => {
  const rawConfigEnabled = providerInstanceConfigEnabledFlag(entry.config);
  if (entry.enabled === false || rawConfigEnabled === false) {
    return false;
  }
  return entry.enabled ?? providerInstanceConfigEnabledFlag(typedConfig) ?? true;
};

/**
 * Build one live entry from a raw config envelope. Returns either a
 * `LiveEntry` plus undefined unavailable shadow, or a shadow snapshot and
 * undefined entry — callers dispatch to the appropriate Ref bucket.
 */
const buildEntry = <R>(input: {
  readonly driversById: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>>;
  readonly parentScope: Scope.Scope;
  readonly instanceId: ProviderInstanceId;
  readonly rawInstanceId: string;
  readonly priorSessions: Ref.Ref<number> | undefined;
  readonly entry: ProviderInstanceConfig;
  readonly admissionLock: Semaphore.Semaphore;
  /** What the clients see now, when this entry was not available before either. */
  readonly shown: ServerProvider | undefined;
}): Effect.Effect<
  | { readonly kind: "live"; readonly live: LiveEntry }
  | { readonly kind: "unavailable"; readonly snapshot: ServerProvider; readonly retry?: true },
  never,
  R | Crypto.Crypto
> =>
  Effect.gen(function* () {
    const { driversById, parentScope, instanceId, rawInstanceId, entry } = input;
    const driver = driversById.get(entry.driver);
    if (!driver) {
      return {
        kind: "unavailable" as const,
        snapshot: yield* buildUnavailableProviderSnapshot({
          driverKind: entry.driver,
          instanceId,
          displayName: entry.displayName,
          accentColor: entry.accentColor,
          reason: `This version of SSHCode does not know the provider '${entry.driver}'. Update SSHCode to use it.`,
        }),
      };
    }

    const decoder = Schema.decodeUnknownEffect(driver.configSchema);
    const decodeResult = yield* decoder(entry.config ?? driver.defaultConfig()).pipe(Effect.result);
    if (decodeResult._tag === "Failure") {
      const issue = decodeResult.failure;
      const fields = schemaErrorFields(Cause.fail(issue));
      yield* Effect.logError("Failed to decode provider instance config", {
        instanceId: rawInstanceId,
        driver: entry.driver,
        detail: issue.message ?? String(issue),
      });
      return {
        kind: "unavailable" as const,
        snapshot: yield* buildUnavailableProviderSnapshot({
          driverKind: entry.driver,
          instanceId,
          displayName: entry.displayName,
          accentColor: entry.accentColor,
          reason: `Some settings of this account are missing or wrong${fields && ` (${fields})`}. Correct them, or add the account again.`,
        }),
      };
    }

    const typedConfig = decodeResult.success;
    const childScope = yield* Scope.make();
    // Attach the child scope to the registry's parent scope: if the
    // registry scope closes, each surviving instance's child scope is
    // closed through this finalizer. `reconcile` manually closes the
    // child scope on remove/replace; subsequent close via the parent's
    // finalizer is a no-op because `Scope.close` is idempotent.
    yield* Scope.addFinalizer(parentScope, Scope.close(childScope, Exit.void).pipe(Effect.ignore));

    const createResult = yield* driver
      .create({
        instanceId,
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        environment: entry.environment ?? [],
        enabled: resolveEntryEnabled(entry, typedConfig),
        config: typedConfig,
      })
      .pipe(Effect.provideService(Scope.Scope, childScope), Effect.result);
    if (createResult._tag === "Failure") {
      const reason = createResult.failure.detail;
      yield* Scope.close(childScope, Exit.void).pipe(Effect.ignore);
      const again = input.shown?.unavailableReason === reason;
      if (!again)
        yield* Effect.logError("Failed to create provider instance", {
          instanceId: rawInstanceId,
          driver: entry.driver,
          detail: createResult.failure.detail,
        });
      return {
        kind: "unavailable" as const,
        retry: true as const,
        snapshot: yield* buildUnavailableProviderSnapshot({
          driverKind: entry.driver,
          instanceId,
          displayName: entry.displayName,
          accentColor: entry.accentColor,
          reason,
          // The same trouble as before is no news for the clients.
          ...(again && input.shown ? { checkedAt: input.shown.checkedAt } : {}),
        }),
      };
    }

    // Sessions can outlive their adapter when local settings are replaced.
    const sessions = input.priorSessions ?? (yield* Ref.make(0));
    const retired = yield* Ref.make(false);
    const instance = createResult.success;
    // A copied settings change must never tear down a provider that still owns a chat.
    const openSession: typeof instance.orchestrationAdapter.openSession = (request) =>
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          input.admissionLock.withPermits(1)(
            Effect.gen(function* () {
              if (yield* Ref.get(retired))
                return yield* new ProviderAdapterOpenSessionError({
                  driver: instance.driverKind,
                  providerSessionId: request.providerSessionId,
                });
              yield* Ref.update(sessions, (count) => count + 1);
            }),
          ),
          () => Ref.update(sessions, (count) => count - 1),
        );
        return yield* instance.orchestrationAdapter.openSession(request);
      });
    // Always start with the driver's snapshot, so clearing an override restores its own icon.
    const overrides = (next: ProviderInstanceConfig) => {
      const fields = {
        ...(next.displayName === entry.displayName ? {} : { displayName: next.displayName }),
        ...(next.accentColor === entry.accentColor ? {} : { accentColor: next.accentColor }),
        ...(next.iconUrl === undefined ? {} : { iconUrl: next.iconUrl }),
        ...(next.trainsOnContent ? { trainsOnContent: true } : {}),
        ...(next.hideLimitRing ? { hideLimitRing: true } : {}),
        ...(next.backupFor === undefined ? {} : { backupFor: next.backupFor }),
      };
      return Object.keys(fields).length ? fields : undefined;
    };
    let current = entry;
    let fields = overrides(entry);
    const present = (provider: ServerProvider): ServerProvider =>
      fields ? { ...provider, ...fields } : provider;
    const source = instance.snapshot;
    const snapshot = {
      ...source,
      getSnapshot: Effect.map(source.getSnapshot, present),
      refresh: Effect.map(source.refresh, present),
      ...(source.refreshBackground && {
        refreshBackground: Effect.map(source.refreshBackground, present),
      }),
      ...(source.refreshUsageLimits && {
        refreshUsageLimits: Effect.map(source.refreshUsageLimits, present),
      }),
      streamChanges: Stream.map(source.streamChanges, present),
    };
    return {
      kind: "live" as const,
      live: {
        instance: {
          ...instance,
          get displayName() {
            return current.displayName;
          },
          get accentColor() {
            return current.accentColor;
          },
          hasOpenSessions: Effect.map(Ref.get(sessions), (count) => count > 0),
          credentialSettings: yield* providerCredentialSettings(entry),
          snapshot,
          orchestrationAdapter: { ...instance.orchestrationAdapter, openSession },
        },
        sessions,
        retired,
        scope: childScope,
        get entry() {
          return current;
        },
        updatePresentation: (next) =>
          Effect.suspend(() => {
            current = next;
            fields = overrides(next);
            return source.republish ?? Effect.void;
          }),
      },
    };
  });

/**
 * Reconcile-only implementation of the mutator. Exposed to the hydration
 * layer; never called directly by the rest of the server.
 */
const makeReconcile = <R>(input: {
  readonly state: RegistryState;
  readonly driversById: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>>;
  readonly parentScope: Scope.Scope;
  readonly deferSessions: boolean;
  readonly retry: Queue.Queue<void>;
  readonly retryFailed: Queue.Queue<void>;
  readonly admissionLock: Semaphore.Semaphore;
}): ((configMap: ProviderInstanceConfigMap) => Effect.Effect<void, never, R | Crypto.Crypto>) => {
  const { state, driversById, parentScope } = input;
  return (configMap: ProviderInstanceConfigMap) =>
    Effect.gen(function* () {
      const previousEntries = yield* Ref.get(state.entries);
      const previousUnavailable = yield* Ref.get(state.unavailable);
      const effective = { ...configMap };
      let presentationChanged = false;
      for (const [id, live] of previousEntries) {
        const next = configMap[id];
        const previous = live.entry;
        if (next && entryEqual(previous, next)) continue;
        if (
          next &&
          live.instance.snapshot.republish &&
          next.driver === previous.driver &&
          next.enabled === previous.enabled &&
          Equal.equals(next.environment, previous.environment) &&
          Equal.equals(next.config, previous.config) &&
          // Cursor also uses the name when creating a sign-in key.
          (next.driver !== "cursor" || next.displayName === previous.displayName)
        ) {
          yield* live.updatePresentation(next);
          presentationChanged = true;
          continue;
        }
        if (input.deferSessions) {
          if (
            (yield* Ref.get(live.sessions)) > 0 ||
            (live.instance.auth?.isChangingCredentials &&
              (yield* live.instance.auth.isChangingCredentials))
          ) {
            effective[id] = live.entry;
            yield* Queue.offer(input.retry, undefined);
          }
        }
      }
      const nextRaw = Object.entries(effective);
      const nextKeys = new Set<ProviderInstanceId>(
        nextRaw.map(([raw]) => ProviderInstanceId.make(raw)),
      );

      // 1. Close scopes for instances that disappeared or whose config
      //    changed. Do this BEFORE creating replacements so ids map 1-to-1
      //    to live scopes at all times.
      const removedIds = [...previousUnavailable.keys()].filter((id) => !nextKeys.has(id));
      const replacedIds = new Set<ProviderInstanceId>();
      for (const [instanceId, live] of previousEntries) {
        if (!nextKeys.has(instanceId)) {
          removedIds.push(instanceId);
          continue;
        }
        const nextEntry = effective[instanceId];
        if (nextEntry !== undefined && !entryEqual(live.entry, nextEntry)) {
          replacedIds.add(instanceId);
        }
      }
      for (const id of [...removedIds, ...replacedIds]) {
        const live = previousEntries.get(id);
        if (live) {
          yield* Ref.set(live.retired, true);
          yield* Scope.close(live.scope, Exit.void).pipe(Effect.ignore);
        }
      }

      // 2. Build additions and replacements. Walk `nextRaw` so the final
      //    entry order follows settings-author order.
      const builtEntries = new Map<ProviderInstanceId, LiveEntry>();
      const builtUnavailable = new Map<ProviderInstanceId, ServerProvider>();
      let orderChanged = false;
      const previousOrder = [...previousEntries.keys()];

      for (const [rawInstanceId, entry] of nextRaw) {
        const instanceId = ProviderInstanceId.make(rawInstanceId);

        const existing = previousEntries.get(instanceId);
        if (existing !== undefined && !replacedIds.has(instanceId)) {
          // No-op update: keep the existing live entry and scope.
          builtEntries.set(instanceId, existing);
          continue;
        }

        const result = yield* buildEntry({
          driversById,
          parentScope,
          admissionLock: input.admissionLock,
          instanceId,
          rawInstanceId,
          entry,
          shown: previousUnavailable.get(instanceId),
          priorSessions: existing?.sessions,
        });
        if (result.kind === "live") {
          builtEntries.set(instanceId, result.live);
        } else {
          builtUnavailable.set(instanceId, result.snapshot);
          if (result.retry) yield* Queue.offer(input.retryFailed, undefined);
        }
      }

      const nextOrder = [...builtEntries.keys()];
      if (previousOrder.length === nextOrder.length) {
        for (let i = 0; i < previousOrder.length; i++) {
          if (previousOrder[i] !== nextOrder[i]) {
            orderChanged = true;
            break;
          }
        }
      } else {
        orderChanged = true;
      }

      const entriesChanged =
        presentationChanged ||
        orderChanged ||
        removedIds.length > 0 ||
        replacedIds.size > 0 ||
        builtEntries.size !== previousEntries.size;
      const unavailableChanged =
        builtUnavailable.size !== previousUnavailable.size ||
        [...builtUnavailable].some(([id, snapshot]) => {
          const prev = previousUnavailable.get(id);
          return prev === undefined || !Equal.equals(prev, snapshot);
        }) ||
        [...previousUnavailable].some(([id]) => !builtUnavailable.has(id));

      // With the account goes what its idle agents left running.
      if (removedIds.length > 0)
        yield* (yield* AgentScope).endLeft?.({ instanceIds: removedIds }) ?? Effect.void;

      yield* Ref.set(state.entries, builtEntries);
      yield* Ref.set(state.unavailable, builtUnavailable);

      if (entriesChanged || unavailableChanged) {
        yield* PubSub.publish(state.changes, undefined);
      }
    });
};

/**
 * Build the registry's runtime state from a concrete configMap. Returns a
 * record containing:
 *
 *   - `registry`: the read-only `ProviderInstanceRegistry["Service"]` to expose
 *     under `ProviderInstanceRegistry`.
 *   - `mutator`: the `ProviderInstanceRegistryMutatorShape` to expose
 *     under `ProviderInstanceRegistryMutator`.
 *   - `reconcile`: the raw reconcile function, provided for convenience so
 *     boot-time layers can hydrate an initial map before publishing the
 *     services.
 *
 * The scope that this effect runs in owns every per-instance child scope
 * created during `reconcile`. Closing that scope closes every live
 * instance.
 */
export const makeProviderInstanceRegistry = <R>(input: {
  readonly drivers: ReadonlyArray<AnyProviderDriver<R>>;
  readonly configMap: ProviderInstanceConfigMap | undefined;
}): Effect.Effect<
  {
    readonly registry: ProviderInstanceRegistry["Service"];
    readonly mutator: ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutatorShape;
  },
  never,
  R | Scope.Scope | Crypto.Crypto
> =>
  Effect.gen(function* () {
    const driversById = new Map<ProviderDriverKind, AnyProviderDriver<R>>(
      input.drivers.map((driver) => [driver.driverKind, driver]),
    );

    // Capture the enclosing scope so per-instance child scopes can be
    // attached to it at `reconcile` time. Without this, `reconcile`
    // called later (e.g. from the hydration layer) would attach child
    // scopes to the *caller's* scope instead of the registry's.
    const parentScope = yield* Scope.Scope;

    // Capture the driver R context at construction time so `reconcile`
    // can be invoked later without re-providing driver dependencies.
    // The service tag's declared `reconcile: Effect<void>` hides R from
    // consumers — we materialize that here.
    const driverContext = yield* Effect.context<R | Crypto.Crypto>();

    const entries = yield* Ref.make<ReadonlyMap<ProviderInstanceId, LiveEntry>>(new Map());
    const unavailable = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ServerProvider>>(new Map());
    const changes = yield* PubSub.unbounded<void>();
    yield* Effect.addFinalizer(() => PubSub.shutdown(changes));

    const state: RegistryState = { entries, unavailable, changes };
    const semaphore = yield* Semaphore.make(1);
    let pending = input.configMap ?? {};
    const agentScope = yield* AgentScope;
    // An account can have been removed while the server was off. Only the first complete
    // settings snapshot can tell us that, never a patch or a failed read.
    const priorOwners = new Set<string>();
    for (const record of yield* agentScope.left ?? Effect.succeed([])) {
      if ("instanceId" in record && typeof record.instanceId === "string")
        priorOwners.add(record.instanceId);
    }
    const retry = yield* Queue.sliding<void>(1);
    const retryFailed = yield* Queue.sliding<void>(1);
    const reconcileWithR = makeReconcile({
      state,
      driversById,
      parentScope,
      deferSessions: false,
      retry,
      retryFailed,
      admissionLock: semaphore,
    });
    const reconcile: ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutatorShape["reconcile"] =
      (configMap) =>
        semaphore.withPermits(1)(
          Effect.gen(function* () {
            pending = configMap;
            yield* reconcileWithR(configMap).pipe(Effect.provideContext(driverContext));
            if (priorOwners.size > 0) {
              const instanceIds = [...priorOwners].filter((id) => !Object.hasOwn(configMap, id));
              if (instanceIds.length) yield* agentScope.endLeft?.({ instanceIds }) ?? Effect.void;
              priorOwners.clear();
            }
          }),
        );
    // Always with the most recent config.
    const retryAfter = (requests: Queue.Queue<void>, delay: "5 seconds" | "1 minute") =>
      Queue.take(requests).pipe(
        Effect.andThen(Effect.sleep(delay)),
        Effect.andThen(
          semaphore.withPermits(1)(
            Effect.suspend(() =>
              reconcileWithR(pending).pipe(Effect.provideContext(driverContext)),
            ),
          ),
        ),
        Effect.forever,
        Effect.forkScoped,
      );
    yield* retryAfter(retry, "5 seconds");
    // A full disk or a folder somebody has since repaired must not cost the account until a restart.
    yield* retryAfter(retryFailed, "1 minute");

    // Hydrate the initial configMap synchronously so callers can read
    // `listInstances` immediately after this effect completes.
    if (input.configMap !== undefined) yield* reconcile(input.configMap);

    const registry: ProviderInstanceRegistry["Service"] = {
      getInstance: (id) => Ref.get(entries).pipe(Effect.map((map) => map.get(id)?.instance)),
      listInstances: Ref.get(entries).pipe(
        Effect.map((map) => Array.from(map.values(), (live) => live.instance)),
      ),
      listUnavailable: Ref.get(unavailable).pipe(
        Effect.map((map) => Array.from(map.values()) as ReadonlyArray<ServerProvider>),
      ),
      // Getters: each read constructs a fresh Stream / Effect descriptor
      // so multiple consumers don't share a single already-started
      // Channel or subscription. Matches the pattern `ProviderRegistry`
      // uses for its own `streamChanges`.
      get streamChanges() {
        return Stream.fromPubSub(changes);
      },
      // Synchronous subscribe — callers that need to consume changes
      // from a forked fibre must acquire the subscription in their own
      // fibre first (via `yield* registry.subscribeChanges`) and only
      // then fork a consumer loop on `Stream.fromSubscription(...)` /
      // `PubSub.take(...)`. See the shape docs for the race this avoids.
      get subscribeChanges() {
        return PubSub.subscribe(changes);
      },
    };

    const mutator: ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutatorShape = {
      reconcile,
      patch: (configMap) =>
        semaphore.withPermits(1)(
          Effect.gen(function* () {
            pending = { ...pending, ...configMap };
            yield* reconcileWithR(pending).pipe(Effect.provideContext(driverContext));
          }),
        ),
    };

    return { registry, mutator };
  });

/**
 * Layer variant that also exposes the mutator tag. Consumed by
 * `ProviderInstanceRegistryHydrationLive` to reconcile on settings
 * changes. Tests that exercise the mutator directly can pair this Layer
 * with a test-local `ServerSettingsService`.
 */
export const layer = <R>(input: {
  readonly drivers: ReadonlyArray<AnyProviderDriver<R>>;
  readonly configMap: ProviderInstanceConfigMap | undefined;
}): Layer.Layer<
  ProviderInstanceRegistry | ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
  never,
  R | Crypto.Crypto
> =>
  Layer.effectContext(
    makeProviderInstanceRegistry(input).pipe(
      Effect.map(({ registry, mutator }) =>
        Context.make(ProviderInstanceRegistry, registry).pipe(
          Context.add(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator, mutator),
        ),
      ),
    ),
  ) as Layer.Layer<
    ProviderInstanceRegistry | ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
    never,
    R | Crypto.Crypto
  >;
