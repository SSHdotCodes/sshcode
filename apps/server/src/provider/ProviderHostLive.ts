/**
 * The server's implementation of `ProviderHost.ProviderHost`, the only server surface
 * provider drivers and adapters may use.
 *
 * @module provider/ProviderHostLive
 */
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ProviderCredentialError } from "@t3tools/provider-core/server/errors";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { ServerActivation } from "../serverActivation.ts";
import * as ChatTemp from "./ChatTemp.ts";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import { harnessEnvironment } from "../secrets/ConnectedTools.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeInternetReachable } from "./internetReach.ts";
import * as ProviderCredentialStore from "./ProviderCredentialStore.ts";

/** The first agent check waits this long after a start, and each further one a little longer. */
const STARTUP_CHECK_DELAY_MS = 2_000;
const STARTUP_CHECK_GAP_MS = 400;
/** At most this many background provider probes run at once; explicit user refreshes bypass this. */
export const MAX_CONCURRENT_BACKGROUND_PROBES = 3;
const GOLDEN_RATIO_CONJUGATE = 0.618033988749895;

/**
 * Caps concurrent background provider checks/probes so startup and periodic
 * refreshes never launch 10+ agent processes simultaneously.
 */
export const makeBackgroundProbeLimiter = (
  maxConcurrent: number = MAX_CONCURRENT_BACKGROUND_PROBES,
) => {
  const semaphore = Semaphore.makeUnsafe(maxConcurrent);
  return <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    semaphore.withPermit(effect);
};

/**
 * Assigns each provider a deterministic phase offset in `[0, 1)` using the
 * golden ratio sequence so any number of providers spread evenly across the
 * refresh interval instead of waking up in synchronized waves.
 */
export const makePeriodicProbeOffsetAssigner = () => {
  let slot = 0;
  return () => (slot++ * GOLDEN_RATIO_CONJUGATE) % 1;
};

/**
 * Releases each waiting provider's first check one after another, once the turns a start
 * continues and the message the user sends first had time to begin: ten agent programs
 * launched in one moment hold those up. The saved statuses show meanwhile. An install without
 * any (its first start) has nothing to show and checks at once, as does a provider added later.
 */
export const spreadStartupChecks = Effect.fnUntraced(function* (
  activation: Effect.Effect<void>,
  hasSavedStatuses: Effect.Effect<boolean>,
) {
  let turn = 0;
  const activated = yield* Effect.cached(
    activation.pipe(
      Effect.andThen(Effect.all({ at: Clock.currentTimeMillis, wait: hasSavedStatuses })),
    ),
  );
  return Effect.gen(function* () {
    const { at, wait } = yield* activated;
    if (!wait) return;
    const due = at + STARTUP_CHECK_DELAY_MS + turn++ * STARTUP_CHECK_GAP_MS;
    const left = due - (yield* Clock.currentTimeMillis);
    if (left > 0) yield* Effect.sleep(Duration.millis(left));
  });
});

export const layer = Layer.effect(
  ProviderHost.ProviderHost,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const activation = yield* ServerActivation;
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const apiKeys = Option.getOrUndefined(yield* Effect.serviceOption(ApiKeyStore.ApiKeyStore));
    const crypto = yield* Crypto.Crypto;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const chatTemp = yield* ChatTemp.ChatTemp;
    const initialProbeReady = activation
      ? yield* spreadStartupChecks(
          activation,
          fileSystem.readDirectory(config.providerStatusCacheDir).pipe(
            Effect.map((names) => names.length > 0),
            Effect.orElseSucceed(() => false),
          ),
        )
      : undefined;
    const withBackgroundProbePermit = makeBackgroundProbeLimiter();
    const nextPeriodicProbeOffsetFraction = makePeriodicProbeOffsetAssigner();
    const internetReachable = makeInternetReachable(yield* HostProcess.Environment);
    return ProviderHost.ProviderHost.of({
      prepareChatEnvironment: (input) =>
        chatTemp.environment(input).pipe(
          Effect.flatMap((environment) => harnessEnvironment(apiKeys, input, environment)),
          Effect.map((environment) =>
            input.threadId ? { ...environment, T3CODE_THREAD_ID: input.threadId } : environment,
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      paths: {
        cwd: config.cwd,
        baseDir: config.baseDir,
        stateDir: config.stateDir,
        providerStatusCacheDir: config.providerStatusCacheDir,
        attachmentsDir: config.attachmentsDir,
      },
      settings: {
        get: serverSettings.getSettings,
        withSnapshot: serverSettings.withSettingsSnapshot,
        changes: serverSettings.streamChanges,
        subscribe: serverSettings.subscribeChanges,
      },
      ...(initialProbeReady ? { initialProbeReady } : {}),
      withBackgroundProbePermit,
      nextPeriodicProbeOffsetFraction,
      internetReachable,
      shouldRunBackgroundWork: backgroundPolicy.shouldRunScopeWork,
      savedApiKey: (name) =>
        apiKeys?.shared(name, { forProvider: true }).pipe(Effect.orElseSucceed(() => undefined)) ??
        Effect.undefined,
      resolveAttachmentPath: (attachment) =>
        resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment }),
      credentials: (namespace, bindingId) =>
        ProviderCredentialStore.make(namespace, bindingId).pipe(
          Effect.map((store) => ({
            binding: store.binding,
            get: store.get.pipe(
              Effect.mapError((cause) => new ProviderCredentialError({ operation: "get", cause })),
            ),
            set: (credentials: Uint8Array) =>
              store
                .set(credentials)
                .pipe(
                  Effect.mapError(
                    (cause) => new ProviderCredentialError({ operation: "set", cause }),
                  ),
                ),
            remove: store.remove.pipe(
              Effect.mapError(
                (cause) => new ProviderCredentialError({ operation: "remove", cause }),
              ),
            ),
          })),
          Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
          Effect.provideService(Crypto.Crypto, crypto),
        ),
    });
  }),
).pipe(Layer.provide(ChatTemp.layer));
