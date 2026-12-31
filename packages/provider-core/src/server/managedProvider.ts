import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  type ServerProvider,
  type ServerProviderUsageLimits,
  ServerSettingsError,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";

import * as ProviderHost from "./ProviderHost.ts";
import { applyUsageLimitsUpdate, resolveUsageLimitsAfterProbe } from "./usageLimits.ts";
import type { ManagedServerProvider } from "./snapshot.ts";

interface ProviderSnapshotState {
  readonly snapshot: ServerProvider;
  readonly enrichmentGeneration: number;
}

/**
 * A periodic check that finds nothing new doubles the wait for the next one,
 * up to this many intervals. Every check starts the provider's CLI, and a
 * provider that is not in use keeps giving the same answer.
 */
export const MAX_UNCHANGED_REFRESH_INTERVALS = 6;

/**
 * A check that failed says nothing about the provider, and nobody may be
 * looking at provider status to ask again, so a provider left in `error` is
 * checked again after these waits, whether or not anyone is looking. After
 * the last one the plain rules apply. That includes one whose program was not
 * there yet: on another computer the server starts first and its tools are
 * installed a minute later, and it kept saying "not available" until someone
 * opened the provider list.
 */
export const ERROR_RECHECK_WAITS_MS: ReadonlyArray<number> = [30_000, 120_000, 600_000];

/** How often a check that came due while nobody was there looks whether somebody is back. */
const OVERDUE_DEMAND_CHECK_MS = 30_000;

const inError = (snapshot: ServerProvider) => snapshot.status === "error";

/** While the internet is out, how often to see whether it is back. */
export const INTERNET_RECHECK_MS = 10_000;

export const NO_INTERNET_MESSAGE =
  "This computer has no internet connection. SSHCode checks again by itself when it is back.";

/** A check whose bad answer could come from a missing connection instead of the account. */
const couldBeOffline = (snapshot: ServerProvider) =>
  snapshot.enabled &&
  snapshot.installed &&
  (snapshot.status !== "ready" || snapshot.auth.status === "unauthenticated");

/**
 * What to show after a check without internet. It says nothing about the account, so the last
 * working status, its account and its models stay. With none to keep, the sign-in is unknown.
 */
const withoutInternet = (
  last: ServerProvider,
  checked: ServerProvider,
  isVersionTooOld?: (version: string) => boolean,
): ServerProvider => {
  // The check finished. The connection watcher owns the next try, so clients
  // can show the result instead of waiting for another status while offline.
  const { refreshing: _refreshing, ...settled } = checked;
  if (
    inError(checked) &&
    checked.auth.status === "unknown" &&
    checked.version &&
    isVersionTooOld?.(checked.version)
  ) {
    return settled;
  }
  const worked =
    last.enabled &&
    last.installed &&
    !last.refreshing &&
    !inError(last) &&
    last.auth.status !== "unauthenticated";
  const sameAccount =
    checked.auth.email === undefined ||
    last.auth.email === undefined ||
    checked.auth.email.toLowerCase() === last.auth.email.toLowerCase();
  if (worked && sameAccount)
    return {
      ...last,
      status: "warning",
      checkedAt: checked.checkedAt,
      message: NO_INTERNET_MESSAGE,
    };
  return {
    ...settled,
    ...(checked.auth.status === "unauthenticated" ? { auth: { status: "unknown" as const } } : {}),
    message: NO_INTERNET_MESSAGE,
  };
};

/** The automatic catalog sweep uses the same fresh checks as the model picker. */
export const ScheduledCatalogRefresh = Context.Reference<boolean>(
  "@t3tools/provider-core/ScheduledCatalogRefresh",
  { defaultValue: () => false },
);

type RefreshReason =
  | "startup"
  | "explicit"
  | "catalog"
  | "background"
  | "periodic"
  | "recheck"
  | "sign-in";

// Each `refreshSnapshot` span carries `provider.refresh.slot`, a number that
// tells sources apart within one server run without naming any of them, so
// traces can separate one provider's overlapping checks from parallel ones.
let refreshSlots = 0;

interface SignInFileFingerprint {
  readonly path: string;
  readonly exists: boolean;
  readonly size: string | null;
  readonly mtimeMs: number | null;
}

const missingSignInFile = (path: string): SignInFileFingerprint => ({
  path,
  exists: false,
  size: null,
  mtimeMs: null,
});

const signInFileFingerprint = (
  fileSystem: FileSystem.FileSystem,
  path: string,
): Effect.Effect<SignInFileFingerprint> =>
  fileSystem.stat(path).pipe(
    Effect.map((info) => ({
      path,
      exists: true,
      size: info.size.toString(),
      mtimeMs: Option.getOrNull(info.mtime)?.getTime() ?? null,
    })),
    // A missing folder or file means the account file is absent, never a watch failure.
    Effect.catch(() => Effect.succeed(missingSignInFile(path))),
  );

const sameSignInFileFingerprints = (
  previous: ReadonlyArray<SignInFileFingerprint>,
  next: ReadonlyArray<SignInFileFingerprint>,
) => JSON.stringify(previous) === JSON.stringify(next);

const signInFilePathsEffect = (
  paths: ReadonlyArray<string> | Effect.Effect<ReadonlyArray<string>>,
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.isEffect(paths) ? (paths as Effect.Effect<ReadonlyArray<string>>) : Effect.succeed(paths);

/** What a check found, without the times it was read at. */
const snapshotFindings = (snapshot: ServerProvider): string =>
  JSON.stringify(snapshot, (key, value: unknown) => (key === "checkedAt" ? undefined : value));

function withUsageLimits(
  snapshot: ServerProvider,
  usageLimits: ServerProvider["usageLimits"],
): ServerProvider {
  if (snapshot.usageLimits === usageLimits) {
    return snapshot;
  }
  const { usageLimits: _previous, ...rest } = snapshot;
  return usageLimits ? { ...rest, usageLimits } : rest;
}

export const makeManagedServerProvider = Effect.fn("makeManagedServerProvider")(function* <
  Settings,
>(input: {
  readonly resolveMaintenance: ManagedServerProvider["resolveMaintenance"];
  readonly getSettings: Effect.Effect<Settings, ServerSettingsError>;
  readonly streamSettings: Stream.Stream<Settings>;
  readonly haveSettingsChanged: (previous: Settings, next: Settings) => boolean;
  readonly initialSnapshot: (settings: Settings) => Effect.Effect<ServerProvider>;
  readonly checkProvider: Effect.Effect<ServerProvider, ServerSettingsError>;
  /** A known startup failure that reconnecting cannot fix. */
  readonly isVersionTooOld?: (version: string) => boolean;
  /** Runs after status publication, on the same refresh cadence and with the same cancellation. */
  readonly checkUsageLimits?: Effect.Effect<ServerProviderUsageLimits | undefined>;
  readonly enrichSnapshot?: (input: {
    readonly settings: Settings;
    readonly snapshot: ServerProvider;
    readonly getSnapshot: Effect.Effect<ServerProvider>;
    readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
    /** True when triggered by startup, periodic, or background refresh rather than an explicit user action. */
    readonly background?: boolean;
    /**
     * Wraps the finite discovery/probe work inside `enrichSnapshot` (never long-lived
     * watcher streams) so background probes share the host concurrency limit and are
     * not interrupted by an unchanged background refresh.
     */
    readonly runProbe?: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  }) => Effect.Effect<void>;
  readonly refreshInterval?: Duration.Input;
  readonly refreshOnInterval?: boolean | ((snapshot: ServerProvider) => boolean);
  readonly checkProviderOnSettingsChange?: (previous: Settings, next: Settings) => boolean;
  /** Sign-in files to stat every 30 seconds; a changed size, modification time, or existence refreshes once. */
  readonly signInFiles?: ReadonlyArray<string> | Effect.Effect<ReadonlyArray<string>>;
  /** Runs when watched sign-in files change, right before invalidating and refreshing. */
  readonly onSignInFilesChanged?: Effect.Effect<void>;
}): Effect.fn.Return<
  ManagedServerProvider,
  ServerSettingsError,
  Scope.Scope | ProviderHost.ProviderHost
> {
  const host = yield* ProviderHost.ProviderHost;
  const refreshSlot = ++refreshSlots;
  const periodicOffsetFraction = host.nextPeriodicProbeOffsetFraction
    ? host.nextPeriodicProbeOffsetFraction()
    : 0;
  let appliedPeriodicOffset = false;
  // The last check whose follow-up came due while nobody was there, until a newer one is made.
  let overdueSinceCheckAt: number | null | undefined;
  let activeEnrichmentGeneration: number | null = null;
  const refreshSemaphore = yield* Semaphore.make(1);
  const changesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<ServerProvider>(),
    PubSub.shutdown,
  );
  const initialSettings = yield* input.getSettings;
  const initialSnapshot = yield* input.initialSnapshot(initialSettings);
  const snapshotStateRef = yield* Ref.make<ProviderSnapshotState>({
    snapshot: initialSnapshot.enabled ? { ...initialSnapshot, refreshing: true } : initialSnapshot,
    enrichmentGeneration: 0,
  });
  const settingsRef = yield* Ref.make(initialSettings);
  const enrichmentFiberRef = yield* Ref.make<Fiber.Fiber<void, unknown> | null>(null);
  const scope = yield* Effect.scope;
  // Findings from the last `checkProvider` run (pre-enrichment) and last
  // published enrichment, so periodic unchanged-check backoff works even when
  // `enrichSnapshot` adds version advisories or discovered models.
  const lastProbedFindingsRef = yield* Ref.make<string | null>(null);
  const lastEnrichedFindingsRef = yield* Ref.make<string | null>(null);
  const lastRefreshCompletedAtRef = yield* Ref.make<number | null>(null);
  // Periodic checks in a row that found nothing new.
  const unchangedChecks = yield* Ref.make(0);
  // Periodic checks in a row that failed or stayed in `error`.
  const consecutivePeriodicFailures = yield* Ref.make(0);
  // Checks made on their own because the provider was left in `error`.
  const errorRechecks = yield* Ref.make(0);
  // The last check ran without internet: check again as soon as that is back.
  const waitingForInternet = yield* Ref.make(false);
  const refreshIntervalChanges = yield* Queue.sliding<void>(1);
  // Bumped whenever settings, watched sign-in files, or caches are invalidated
  // so a post-invalidation refresh never coalesces with an older in-flight one.
  const refreshEpochRef = yield* Ref.make(0);
  type RefreshKind = "startup" | "background" | "explicit";
  type InFlightRefresh = {
    readonly epoch: number;
    readonly kind: RefreshKind;
    readonly probe: number;
    readonly completion: Deferred.Deferred<ServerProvider, ServerSettingsError>;
  };
  const inFlightRefreshRef = yield* Ref.make<Option.Option<InFlightRefresh>>(Option.none());
  // Numbers this source's checks for `provider.refresh.probe`; callers that
  // join a check report the number of the one they joined.
  let refreshProbes = 0;
  const inFlightUsageRef = yield* Ref.make<
    Option.Option<{
      readonly generation: number;
      readonly completion: Deferred.Deferred<ServerProvider>;
    }>
  >(Option.none());
  // The provider is in use or was asked about: check at the plain interval
  // again. Only the first sign after a quiet spell restarts the wait, so steady
  // use cannot keep postponing the next check.
  const resumePlainInterval = Effect.all([
    Ref.getAndSet(unchangedChecks, 0),
    Ref.getAndSet(consecutivePeriodicFailures, 0),
  ]).pipe(
    Effect.flatMap(([unchanged, failures]) =>
      unchanged > 0 || failures > 0 ? Queue.offer(refreshIntervalChanges, undefined) : Effect.void,
    ),
    Effect.asVoid,
  );
  const signInFileSystem =
    input.signInFiles !== undefined
      ? Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem))
      : undefined;
  const signInFingerprintsRef =
    input.signInFiles !== undefined && signInFileSystem !== undefined
      ? yield* Ref.make<ReadonlyArray<SignInFileFingerprint> | null>(null)
      : undefined;
  const readSignInFilePaths =
    input.signInFiles !== undefined ? signInFilePathsEffect(input.signInFiles) : undefined;
  const readSignInFingerprints =
    signInFileSystem !== undefined && readSignInFilePaths !== undefined
      ? readSignInFilePaths.pipe(
          Effect.catch(() => Effect.succeed([] as ReadonlyArray<string>)),
          Effect.flatMap((paths) => {
            const uniquePaths = [...new Set(paths)].sort();
            return Effect.all(
              uniquePaths.map((path) => signInFileFingerprint(signInFileSystem, path)),
              { concurrency: "unbounded" },
            );
          }),
        )
      : undefined;
  // Re-baseline after a probe or usage read so a provider CLI that rewrites or
  // touches its own auth file (e.g., refreshing a token during `muse usage`) does
  // not trigger the 30-second sign-in watcher in a self-feeding loop.
  const rebaselineSignInFiles = (enabled: boolean): Effect.Effect<void> => {
    if (signInFingerprintsRef === undefined || readSignInFingerprints === undefined) {
      return Effect.void;
    }
    if (!enabled) {
      return Ref.set(signInFingerprintsRef, null);
    }
    return readSignInFingerprints.pipe(
      Effect.flatMap((next) =>
        Ref.update(signInFingerprintsRef, (previous) => {
          // A program can touch its file on every check. A file appearing or disappearing
          // mid-check can instead be a sign-in or sign-out the result missed. Let the poll see it.
          if (
            previous?.some(
              (file, i) => file.path === next[i]?.path && file.exists !== next[i]?.exists,
            )
          )
            return previous;
          return next;
        }),
      ),
    );
  };

  // A check that says "signed out" may have read the files just before someone signed in. The
  // watcher then gets to see that change, once: a program can also write its file on every check.
  let leftSignInChangeToWatcher = false;
  const rebaselineAfterCheck = (checked: ServerProvider): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (
        checked.enabled &&
        checked.auth.status === "unauthenticated" &&
        !leftSignInChangeToWatcher
      ) {
        leftSignInChangeToWatcher = true;
        return Effect.void;
      }
      return rebaselineSignInFiles(checked.enabled);
    });

  const publishEnrichedSnapshot = Effect.fn("publishEnrichedSnapshot")(function* (
    generation: number,
    nextSnapshot: ServerProvider,
  ) {
    const snapshotToPublish = yield* Ref.modify(snapshotStateRef, (state) => {
      if (state.enrichmentGeneration !== generation) {
        return [null, state] as const;
      }
      // Enrichment derives from the snapshot it was handed; a runtime usage
      // update that landed since must not be reverted by it.
      const merged = withUsageLimits(nextSnapshot, state.snapshot.usageLimits);
      if (Equal.equals(state.snapshot, merged)) {
        return [null, state] as const;
      }
      return [merged, { ...state, snapshot: merged }] as const;
    });
    if (snapshotToPublish === null) {
      return;
    }
    yield* PubSub.publish(changesPubSub, snapshotToPublish);
    const enrichedFindings = snapshotFindings(snapshotToPublish);
    const previousEnriched = yield* Ref.getAndSet(lastEnrichedFindingsRef, enrichedFindings);
    if (previousEnriched !== null && previousEnriched !== enrichedFindings) {
      yield* resumePlainInterval;
    }
  });

  const runUsageLimitsProbe = (expectedGeneration: number): Effect.Effect<ServerProvider> => {
    const checkUsageLimits = input.checkUsageLimits;
    if (!checkUsageLimits) {
      return Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot));
    }
    return Effect.suspend(() =>
      Ref.get(snapshotStateRef).pipe(
        Effect.flatMap((currentState) => {
          if (
            !currentState.snapshot.enabled ||
            currentState.enrichmentGeneration !== expectedGeneration
          ) {
            return Effect.succeed(currentState.snapshot);
          }
          return Ref.modify(
            inFlightUsageRef,
            (
              inFlight,
            ): readonly [
              { readonly owner: boolean; readonly completion: Deferred.Deferred<ServerProvider> },
              Option.Option<{
                readonly generation: number;
                readonly completion: Deferred.Deferred<ServerProvider>;
              }>,
            ] => {
              if (Option.isSome(inFlight) && inFlight.value.generation === expectedGeneration) {
                return [{ owner: false, completion: inFlight.value.completion }, inFlight];
              }
              const completion = Deferred.makeUnsafe<ServerProvider>();
              return [
                { owner: true, completion },
                Option.some({ generation: expectedGeneration, completion }),
              ];
            },
          ).pipe(
            Effect.flatMap(({ owner, completion }) => {
              if (!owner) {
                return Deferred.await(completion);
              }
              const run = checkUsageLimits.pipe(
                Effect.flatMap((probed) =>
                  probed === undefined
                    ? Effect.void
                    : Effect.gen(function* () {
                        yield* rebaselineSignInFiles(
                          (yield* Ref.get(snapshotStateRef)).snapshot.enabled,
                        );
                        const now = yield* Clock.currentTimeMillis;
                        const next = yield* Ref.modify(snapshotStateRef, (state) => {
                          if (state.enrichmentGeneration !== expectedGeneration) {
                            return [null, state] as const;
                          }
                          const limits = resolveUsageLimitsAfterProbe({
                            now,
                            published: state.snapshot.usageLimits,
                            probed,
                          });
                          const nextSnapshot = withUsageLimits(state.snapshot, limits);
                          return nextSnapshot === state.snapshot
                            ? ([null, state] as const)
                            : ([nextSnapshot, { ...state, snapshot: nextSnapshot }] as const);
                        });
                        if (next !== null) yield* PubSub.publish(changesPubSub, next);
                      }),
                ),
                Effect.ignoreCause({ log: true }),
                Effect.andThen(
                  Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot)),
                ),
                Effect.onExit((exit) =>
                  Ref.update(inFlightUsageRef, (current) =>
                    Option.isSome(current) && current.value.completion === completion
                      ? Option.none()
                      : current,
                  ).pipe(Effect.andThen(Deferred.done(completion, exit))),
                ),
              );
              return Effect.forkIn(run, scope, { startImmediately: true }).pipe(
                Effect.andThen(Deferred.await(completion)),
              );
            }),
          );
        }),
      ),
    );
  };

  const restartSnapshotEnrichment = Effect.fn("restartSnapshotEnrichment")(function* (
    settings: Settings,
    snapshot: ServerProvider,
    generation: number,
    options?: { readonly background?: boolean },
  ) {
    const previousFiber = yield* Ref.getAndSet(enrichmentFiberRef, null);
    if (previousFiber) {
      yield* Fiber.interrupt(previousFiber).pipe(Effect.ignore);
    }
    activeEnrichmentGeneration = null;

    // Enrichment resolves binaries and package-manager state, which a disabled
    // provider has no use for.
    if ((!input.enrichSnapshot && !input.checkUsageLimits) || !snapshot.enabled) {
      return;
    }

    const ignoreNonInterrupt = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Provider snapshot enrichment failed", {
                cause: Cause.pretty(cause),
              }),
        ),
        Effect.asVoid,
      );
    const usageLimits = input.checkUsageLimits
      ? runUsageLimitsProbe(generation).pipe(Effect.asVoid)
      : undefined;
    const isBackground = options?.background === true;
    const runProbe = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
      const guarded =
        isBackground && host.withBackgroundProbePermit
          ? host.withBackgroundProbePermit(effect)
          : effect;
      return Effect.acquireUseRelease(
        Effect.sync(() => {
          activeEnrichmentGeneration = generation;
        }),
        () => guarded,
        () =>
          Effect.sync(() => {
            if (activeEnrichmentGeneration === generation) {
              activeEnrichmentGeneration = null;
            }
          }),
      );
    };
    const fiber = yield* Effect.all(
      [
        usageLimits ? ignoreNonInterrupt(usageLimits) : Effect.void,
        input.enrichSnapshot
          ? ignoreNonInterrupt(
              input.enrichSnapshot({
                settings,
                snapshot,
                getSnapshot: Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot)),
                publishSnapshot: (nextSnapshot) =>
                  publishEnrichedSnapshot(generation, nextSnapshot),
                ...(options?.background === undefined ? {} : { background: options.background }),
                runProbe,
              }),
            )
          : Effect.void,
      ],
      { concurrency: "unbounded", discard: true },
    ).pipe(ignoreNonInterrupt, Effect.forkIn(scope));

    yield* Ref.set(enrichmentFiberRef, fiber);
  });

  const applySnapshotBase = Effect.fn("applySnapshot")(function* (
    nextSettings: Settings,
    options?: { readonly forceRefresh?: boolean; readonly background?: boolean },
  ) {
    const forceRefresh = options?.forceRefresh === true;
    const isBackground = options?.background === true;
    const previousSettings = yield* Ref.get(settingsRef);
    if (!forceRefresh && !input.haveSettingsChanged(previousSettings, nextSettings)) {
      yield* Ref.set(settingsRef, nextSettings);
      return yield* Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot));
    }

    if (
      !forceRefresh &&
      input.checkProviderOnSettingsChange?.(previousSettings, nextSettings) === false
    ) {
      const state = yield* Ref.get(snapshotStateRef);
      const nextGeneration = state.enrichmentGeneration + 1;
      yield* Ref.set(snapshotStateRef, {
        ...state,
        enrichmentGeneration: nextGeneration,
      });
      yield* Ref.set(settingsRef, nextSettings);
      yield* restartSnapshotEnrichment(nextSettings, state.snapshot, nextGeneration, {
        background: false,
      });
      return state.snapshot;
    }

    const previousProbedFindings = yield* Ref.get(lastProbedFindingsRef);
    const checkedSnapshot = yield* isBackground && host.withBackgroundProbePermit
      ? host.withBackgroundProbePermit(input.checkProvider)
      : input.checkProvider;
    const offline =
      couldBeOffline(checkedSnapshot) &&
      host.internetReachable !== undefined &&
      !(yield* host.internetReachable);
    yield* Ref.set(waitingForInternet, offline);
    const lastSnapshot = (yield* Ref.get(snapshotStateRef)).snapshot;
    const probedSnapshot = !offline
      ? checkedSnapshot
      : withoutInternet(
          // Changed settings can name another account or program: nothing to keep.
          forceRefresh ? lastSnapshot : { ...lastSnapshot, installed: false },
          checkedSnapshot,
          input.isVersionTooOld,
        );
    const nextProbedFindings = snapshotFindings(probedSnapshot);
    const keepRunningEnrichment =
      isBackground &&
      activeEnrichmentGeneration !== null &&
      previousProbedFindings !== null &&
      previousProbedFindings === nextProbedFindings;
    // The result is fixed now. A refresh from a subscriber to this publication
    // must not join the old check while its enrichment fiber is starting.
    yield* Ref.update(refreshEpochRef, (epoch) => epoch + 1);
    yield* Ref.set(lastProbedFindingsRef, nextProbedFindings);
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.set(lastRefreshCompletedAtRef, now);
    yield* rebaselineAfterCheck(probedSnapshot);
    const { snapshot: nextSnapshot, generation: nextGeneration } = yield* Ref.modify(
      snapshotStateRef,
      (state) => {
        const generation =
          !keepRunningEnrichment && (input.enrichSnapshot || input.checkUsageLimits)
            ? state.enrichmentGeneration + 1
            : state.enrichmentGeneration;
        // Only merge usage readings for the same account.
        const previous = state.snapshot.auth;
        const differs = (a: string | undefined, b: string | undefined) =>
          a !== undefined && b !== undefined && a !== b;
        // Limits read without a workspace cannot be attributed to a new one,
        // and signing out must clear the previous account's usage reading.
        const switchedAccount =
          (previous.status === "authenticated" &&
            probedSnapshot.auth.status === "unauthenticated") ||
          differs(probedSnapshot.auth.email?.toLowerCase(), previous.email?.toLowerCase()) ||
          (probedSnapshot.auth.workspaceId !== undefined &&
            probedSnapshot.auth.workspaceId !== previous.workspaceId);
        const usageLimits = switchedAccount
          ? probedSnapshot.usageLimits
          : resolveUsageLimitsAfterProbe({
              now,
              published: state.snapshot.usageLimits,
              probed:
                offline || (input.checkUsageLimits && probedSnapshot.usageLimits === undefined)
                  ? state.snapshot.usageLimits
                  : probedSnapshot.usageLimits,
            });
        // A failed limits read can omit the workspace id. Keep it so the registry
        // can attribute its older reading to the workspace it was read for.
        const workspaceId =
          !switchedAccount &&
          (usageLimits !== probedSnapshot.usageLimits ||
            probedSnapshot.usageLimits?.unavailable?.reason === "probeFailed")
            ? previous.workspaceId
            : undefined;
        const snapshot = withUsageLimits(
          workspaceId && !probedSnapshot.auth.workspaceId
            ? { ...probedSnapshot, auth: { ...probedSnapshot.auth, workspaceId } }
            : probedSnapshot,
          usageLimits,
        );
        return [
          { snapshot, generation },
          { snapshot, enrichmentGeneration: generation },
        ] as const;
      },
    );
    yield* Ref.set(settingsRef, nextSettings);
    yield* PubSub.publish(changesPubSub, nextSnapshot);
    if (!keepRunningEnrichment) {
      yield* restartSnapshotEnrichment(nextSettings, nextSnapshot, nextGeneration, {
        background: isBackground,
      });
    }
    return nextSnapshot;
  });
  const applySnapshot = (
    nextSettings: Settings,
    options?: { readonly forceRefresh?: boolean; readonly background?: boolean },
  ) =>
    refreshSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const before = (yield* Ref.get(snapshotStateRef)).snapshot;
        const wasWaiting = yield* Ref.get(waitingForInternet);
        const next = yield* applySnapshotBase(nextSettings, options);
        const waiting = yield* Ref.get(waitingForInternet);
        if (!inError(next)) {
          yield* Ref.set(errorRechecks, 0);
        }
        if (waiting ? !wasWaiting : inError(next) && !inError(before)) {
          // The check loop may be in a long wait: a new failure starts its own.
          yield* Queue.offer(refreshIntervalChanges, undefined);
        }
        return next;
      }),
    );

  const invalidate = Ref.update(refreshEpochRef, (epoch) => epoch + 1).pipe(Effect.asVoid);

  /**
   * Runtime usage updates arrive between probes. They patch only
   * `usageLimits` on whatever snapshot is published and leave the enrichment
   * generation alone, so an in-flight enrichment still lands.
   */
  const applyUsageLimits: ManagedServerProvider["applyUsageLimits"] = (update) =>
    Effect.gen(function* () {
      const snapshotToPublish = yield* Ref.modify(snapshotStateRef, (state) => {
        const usageLimits = applyUsageLimitsUpdate({
          previous: state.snapshot.usageLimits,
          update,
          checkedAt: update.checkedAt,
        });
        // `applyUsageLimitsUpdate` hands back the same object when nothing
        // moved, which is the common case for Codex's per-tick notification.
        if (usageLimits === state.snapshot.usageLimits) {
          return [null, state] as const;
        }
        const snapshot = withUsageLimits(state.snapshot, usageLimits);
        return [snapshot, { ...state, snapshot }] as const;
      });
      if (snapshotToPublish !== null) {
        yield* PubSub.publish(changesPubSub, snapshotToPublish);
      }
    });

  // Reserving a shared check and starting its worker must happen together.
  // Closing the picker can cancel a waiter, never strand other callers on a
  // completion whose worker hasn't started. The worker belongs to the provider.
  const startOrJoin = Effect.fnUntraced(function* (kind: RefreshKind, background: boolean) {
    const currentEpoch = yield* Ref.get(refreshEpochRef);
    type RefreshDecision = {
      readonly action: "join" | "wait-and-retry" | "run";
      readonly probe: number;
      readonly completion: Deferred.Deferred<ServerProvider, ServerSettingsError>;
    };
    const decision = yield* Ref.modify(
      inFlightRefreshRef,
      (inFlight): readonly [RefreshDecision, Option.Option<InFlightRefresh>] => {
        if (Option.isSome(inFlight)) {
          const { probe, completion } = inFlight.value;
          const needsFreshCheck = kind === "explicit" && inFlight.value.kind === "background";
          return inFlight.value.epoch === currentEpoch && !needsFreshCheck
            ? [{ action: "join", probe, completion }, inFlight]
            : [{ action: "wait-and-retry", probe, completion }, inFlight];
        }
        const completion = Deferred.makeUnsafe<ServerProvider, ServerSettingsError>();
        const probe = ++refreshProbes;
        return [
          { action: "run", probe, completion },
          Option.some({ epoch: currentEpoch, kind, probe, completion }),
        ];
      },
    );
    if (decision.action === "run") {
      const run = input.getSettings.pipe(
        Effect.flatMap((nextSettings) =>
          applySnapshot(nextSettings, { forceRefresh: true, background }),
        ),
        Effect.onExit((exit) =>
          Ref.update(inFlightRefreshRef, (current) =>
            Option.isSome(current) && current.value.completion === decision.completion
              ? Option.none()
              : current,
          ).pipe(Effect.andThen(Deferred.done(decision.completion, exit))),
        ),
      );
      yield* Effect.forkIn(run, scope, { startImmediately: true, uninterruptible: false });
    }
    return decision;
  }, Effect.uninterruptible);

  // A picker or Settings refresh can share startup or another explicit check.
  // If a timer, file watcher or usage poll started first, follow it with one
  // fresh check. These internal passes can bypass the registry's own queue.
  const refreshSnapshot = Effect.fn("refreshSnapshot")(function* (reason: RefreshReason) {
    const kind: RefreshKind =
      reason === "catalog"
        ? "explicit"
        : reason === "startup" || reason === "explicit"
          ? reason
          : "background";
    const background = kind !== "explicit" && reason !== "sign-in";
    yield* Effect.annotateCurrentSpan({
      "provider.refresh.slot": refreshSlot,
      "provider.refresh.reason": reason,
    });
    let retriedInterruptedCheck = false;
    for (let waits = 0; ; waits += 1) {
      const decision = yield* startOrJoin(kind, background);
      if (decision.action !== "wait-and-retry") {
        // `waits` counts checks this caller sat out first: a stale or
        // background check it could not share, or a joined one interrupted.
        yield* Effect.annotateCurrentSpan({
          "provider.refresh.outcome": decision.action === "run" ? "ran" : "joined",
          "provider.refresh.probe": decision.probe,
          "provider.refresh.waits": waits,
        });
      }
      if (decision.action === "join") {
        // Account changes can interrupt the owner of a shared probe. A caller
        // that only joined that probe still needs one check of its own.
        const result = yield* Effect.exit(Deferred.await(decision.completion));
        if (Exit.isSuccess(result)) return result.value;
        if (!retriedInterruptedCheck && Cause.hasInterruptsOnly(result.cause)) {
          retriedInterruptedCheck = true;
          continue;
        }
        return yield* Effect.failCause(result.cause);
      }
      if (decision.action === "wait-and-retry") {
        // Invalidation may come from logout, which interrupts the older check.
        // Its interrupted result does not cancel the new account's probe.
        yield* Deferred.await(decision.completion).pipe(Effect.ignoreCause());
        continue;
      }
      return yield* Deferred.await(decision.completion);
    }
  });

  if (signInFingerprintsRef !== undefined && readSignInFingerprints !== undefined) {
    const pollSignInFiles = Effect.gen(function* () {
      const enabled = (yield* Ref.get(snapshotStateRef)).snapshot.enabled;
      if (!enabled) {
        yield* Ref.set(signInFingerprintsRef, null);
        return;
      }
      const next = yield* readSignInFingerprints;
      const previous = yield* Ref.getAndSet(signInFingerprintsRef, next);
      const samePaths =
        previous !== null &&
        previous.length === next.length &&
        previous.every((fingerprint, index) => fingerprint.path === next[index]?.path);
      const changed = previous !== null && samePaths && !sameSignInFileFingerprints(previous, next);
      if (!changed) leftSignInChangeToWatcher = false;
      if (changed) {
        yield* input.onSignInFilesChanged ?? Effect.void;
        yield* invalidate;
        yield* refreshSnapshot("sign-in").pipe(Effect.ignoreCause({ log: true }));
      }
    });
    yield* Stream.fromEffectSchedule(pollSignInFiles, Schedule.spaced("30 seconds")).pipe(
      Stream.runDrain,
      Effect.ignoreCause({ log: true }),
      Effect.forkScoped,
    );
  }

  const periodicRefresh = Effect.fnUntraced(function* (reason: "periodic" | "recheck") {
    const beforeProbed = yield* Ref.get(lastProbedFindingsRef);
    const result = yield* refreshSnapshot(reason).pipe(Effect.result);
    if (result._tag === "Failure") {
      yield* Ref.update(consecutivePeriodicFailures, (failures) => failures + 1);
      return yield* result.failure;
    }
    const next = result.success;
    const afterProbed = yield* Ref.get(lastProbedFindingsRef);
    const unchanged = beforeProbed !== null && afterProbed !== null && beforeProbed === afterProbed;
    yield* Ref.update(unchangedChecks, (count) => (unchanged ? count + 1 : 0));
    yield* Ref.update(consecutivePeriodicFailures, (failures) =>
      inError(next) ? failures + 1 : 0,
    );
  });

  const mayCheckOnTimer = (snapshot: ServerProvider) =>
    snapshot.enabled &&
    input.refreshOnInterval !== false &&
    (typeof input.refreshOnInterval !== "function" || input.refreshOnInterval(snapshot));

  const hasProviderStatusDemand = Effect.gen(function* () {
    const state = yield* Ref.get(snapshotStateRef);
    if (!mayCheckOnTimer(state.snapshot)) return false;
    const instanceId = state.snapshot.instanceId;
    const [genericDemand, instanceDemand] = yield* Effect.all([
      host.shouldRunBackgroundWork({ type: "provider-status" }),
      host.shouldRunBackgroundWork({ type: "provider-status", instanceId }),
    ]);
    return genericDemand || instanceDemand;
  });

  const getRefreshInterval =
    input.refreshInterval !== undefined
      ? Effect.succeed(input.refreshInterval)
      : host.settings.get.pipe(
          Effect.map(
            (settings) =>
              resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
          ),
          Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
        );

  if (input.refreshInterval === undefined) {
    const serverSettingsChanges = yield* host.settings.subscribe;
    yield* serverSettingsChanges.pipe(
      Stream.map((settings) =>
        Duration.toMillis(
          resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
        ),
      ),
      Stream.changes,
      Stream.runForEach(() => Queue.offer(refreshIntervalChanges, undefined).pipe(Effect.asVoid)),
      Effect.forkScoped,
    );
  }

  yield* Stream.runForEach(input.streamSettings, (nextSettings) =>
    invalidate.pipe(
      Effect.andThen(applySnapshot(nextSettings)),
      // Signing out can cut this check off; the next change must still be followed.
      Effect.ignoreCause({ log: true }),
      Effect.andThen(resumePlainInterval),
    ),
  ).pipe(Effect.forkScoped);

  yield* Effect.forever(
    Effect.all([
      getRefreshInterval,
      Ref.get(unchangedChecks),
      Ref.get(consecutivePeriodicFailures),
      Ref.get(snapshotStateRef),
      Ref.get(errorRechecks),
      Ref.get(waitingForInternet),
      Ref.get(lastRefreshCompletedAtRef),
      Clock.currentTimeMillis,
    ]).pipe(
      Effect.flatMap(
        ([
          refreshInterval,
          unchanged,
          failures,
          state,
          rechecks,
          awaitingInternet,
          lastCompletedAt,
          nowMs,
        ]) => {
          // Whatever the timers say: the status shown is from before the outage.
          if (awaitingInternet)
            return Effect.sleep(Duration.millis(INTERNET_RECHECK_MS)).pipe(
              Effect.andThen(host.internetReachable ?? Effect.succeed(true)),
              // Someone can have checked it meanwhile.
              Effect.zip(Ref.get(waitingForInternet)),
              Effect.flatMap(([back, waiting]) =>
                back && waiting ? periodicRefresh("recheck") : Effect.void,
              ),
            );
          const intervalMs = Duration.toMillis(Duration.fromInputUnsafe(refreshInterval));
          const backoffSteps = Math.max(unchanged, failures);
          const plainWaitMs =
            intervalMs <= 0
              ? 60_000
              : intervalMs * Math.min(2 ** backoffSteps, MAX_UNCHANGED_REFRESH_INTERVALS);
          const elapsedSinceRefresh =
            lastCompletedAt === null ? 0 : Math.max(0, nowMs - lastCompletedAt);
          const remainingPlainWaitMs =
            intervalMs > 0 && elapsedSinceRefresh > 0 && elapsedSinceRefresh < plainWaitMs
              ? Math.max(1, plainWaitMs - elapsedSinceRefresh)
              : plainWaitMs;
          // Up to half an interval sooner, once: spread out, and nothing is noticed later.
          const phaseOffsetMs =
            intervalMs > 0 && !appliedPeriodicOffset
              ? Math.round((intervalMs * periodicOffsetFraction) / 2)
              : 0;
          const staggeredPlainWaitMs = Math.max(1, remainingPlainWaitMs - phaseOffsetMs);
          const errorWaitMs =
            intervalMs > 0 && inError(state.snapshot) && mayCheckOnTimer(state.snapshot)
              ? ERROR_RECHECK_WAITS_MS[rechecks]
              : undefined;
          const recheckError = errorWaitMs !== undefined && errorWaitMs <= staggeredPlainWaitMs;
          const overdue = intervalMs > 0 && overdueSinceCheckAt === lastCompletedAt;
          const waitMs = recheckError
            ? errorWaitMs
            : overdue
              ? Math.min(staggeredPlainWaitMs, OVERDUE_DEMAND_CHECK_MS)
              : staggeredPlainWaitMs;
          // Races the wait against a settings change or a sign of use, not a timeout.
          return Effect.raceFirst(
            Effect.sleep(Duration.millis(waitMs)).pipe(Effect.as(true)),
            Queue.take(refreshIntervalChanges).pipe(Effect.as(false)),
          ).pipe(
            Effect.flatMap((intervalElapsed) => {
              if (!intervalElapsed) {
                return Effect.all([
                  Ref.set(unchangedChecks, 0),
                  Ref.set(consecutivePeriodicFailures, 0),
                ]).pipe(Effect.asVoid);
              }
              if (recheckError) {
                return Ref.update(errorRechecks, (count) => count + 1).pipe(
                  Effect.andThen(periodicRefresh("recheck")),
                );
              }
              if (intervalMs <= 0) {
                return Effect.void;
              }
              return Effect.gen(function* () {
                const latestCompletedAt = yield* Ref.get(lastRefreshCompletedAtRef);
                const now = yield* Clock.currentTimeMillis;
                // If an explicit or sign-in refresh completed while the timer was
                // sleeping, skip firing a redundant periodic check immediately.
                if (
                  latestCompletedAt !== null &&
                  latestCompletedAt !== lastCompletedAt &&
                  now - latestCompletedAt < plainWaitMs - phaseOffsetMs
                ) {
                  return;
                }
                appliedPeriodicOffset = true;
                const shouldRefresh = yield* hasProviderStatusDemand;
                if (shouldRefresh) {
                  overdueSinceCheckAt = undefined;
                  yield* periodicRefresh("periodic");
                } else if (mayCheckOnTimer((yield* Ref.get(snapshotStateRef)).snapshot)) {
                  overdueSinceCheckAt = latestCompletedAt;
                }
              });
            }),
          );
        },
      ),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(Effect.forkScoped);

  // The host can hold this check back for a while; one asked for meanwhile has done its work.
  const initialCheck = host.initialProbeReady
    ? host.initialProbeReady.pipe(
        Effect.andThen(Ref.get(lastRefreshCompletedAtRef)),
        Effect.flatMap((checkedAt) =>
          checkedAt === null ? refreshSnapshot("startup") : Effect.void,
        ),
      )
    : refreshSnapshot("startup");
  yield* initialCheck.pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);

  return {
    resolveMaintenance: input.resolveMaintenance,
    getSnapshot: Ref.get(snapshotStateRef).pipe(Effect.map((state) => state.snapshot)),
    republish: Effect.suspend(() =>
      PubSub.publish(changesPubSub, Ref.getUnsafe(snapshotStateRef).snapshot).pipe(Effect.asVoid),
    ),
    refresh: Effect.gen(function* () {
      const scheduled = yield* ScheduledCatalogRefresh;
      const before = scheduled ? yield* Ref.get(lastProbedFindingsRef) : null;
      const checked = yield* refreshSnapshot(scheduled ? "catalog" : "explicit");
      // A timer finding the same healthy account isn't a sign of use. A change
      // in the models published later also wakes the timer in publishEnrichedSnapshot.
      if (
        before === null ||
        checked.status !== "ready" ||
        before !== (yield* Ref.get(lastProbedFindingsRef))
      )
        yield* resumePlainInterval;
      return checked;
    }).pipe(Effect.tapError(Effect.logError), Effect.orDie),
    refreshBackground: refreshSnapshot("background").pipe(
      Effect.tapError(Effect.logError),
      Effect.orDie,
    ),
    ...(input.checkUsageLimits === undefined
      ? {}
      : {
          refreshUsageLimits: Ref.get(snapshotStateRef).pipe(
            Effect.flatMap((state) => runUsageLimitsProbe(state.enrichmentGeneration)),
          ),
        }),
    invalidate,
    applyUsageLimits,
    get streamChanges() {
      return Stream.fromPubSub(changesPubSub);
    },
  } satisfies ManagedServerProvider;
});
