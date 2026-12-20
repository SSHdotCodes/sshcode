import {
  ProviderSetupError,
  type AcpRegistryProbeAuthMethod,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import type { AcpRegistrySettings } from "../settings.ts";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { runSignInTerminal } from "@t3tools/provider-core/server/signInTerminal";
import {
  normalizeAcpRegistryAuthMethods,
  normalizeAcpRegistryWebUrl,
  stripAcpBridgeEnvironment,
  unscopedAcpSpawn,
} from "./probe.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import { miniMaxKeySignIn } from "./minimaxAcp.ts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

const MAX_ERROR_MESSAGE_LENGTH = 500;

const appendDetail = (detail: string, reason: string): string => {
  let message = reason.trim();
  if (message.length > MAX_ERROR_MESSAGE_LENGTH) {
    message = `${message.slice(0, MAX_ERROR_MESSAGE_LENGTH).trimEnd()}…`;
  }
  if (message.length === 0) return detail;
  const trimmed = detail.trimEnd();
  const prefix = trimmed.endsWith(".") ? `${trimmed} ` : `${trimmed}. `;
  return `${prefix}${message}`;
};

export const formatFailureDetail = (detail: string, cause?: unknown): string => {
  const unwrapped = Cause.isCause(cause) ? Cause.squash(cause) : cause;
  if (!isAcpRequestError(unwrapped)) return detail;
  // Qwen returns "Internal error" and puts the missing key in JSON-RPC data.
  // Keep arbitrary diagnostics and their possible credential values out of the failed state.
  const data = unwrapped.data;
  const reason = Predicate.hasProperty(data, "details") ? data.details : data;
  if (
    unwrapped.method === "authenticate" &&
    typeof reason === "string" &&
    /^Missing API key\b/iu.test(reason) &&
    !/API key/iu.test(unwrapped.errorMessage)
  ) {
    const variable = /set the environment variable ['"]([A-Z][A-Z0-9_]{0,48}_API_KEY)['"]/u.exec(
      reason.slice(0, MAX_ERROR_MESSAGE_LENGTH),
    )?.[1];
    return appendDetail(
      detail,
      variable === undefined
        ? "Set an API key in the agent's settings and try again."
        : `Set an API key in the agent's settings or set ${variable} and try again.`,
    );
  }
  return appendDetail(detail, unwrapped.errorMessage);
};

type Runtime = Pick<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  "initialize" | "authenticate" | "start" | "handleElicitation" | "logout"
>;

const LOCAL_AUTH_METHODS_TTL_MS = 30 * 60 * 1_000;
const AUTH_DISCOVERY_FAILURE_BASE_MS = 60_000;
const AUTH_DISCOVERY_FAILURE_MAX_MS = 15 * 60 * 1_000;

export interface SeededAcpRegistryAuthMethods {
  readonly version: string | null;
  readonly methods: ReadonlyArray<AcpRegistryProbeAuthMethod>;
  readonly observedAt: number;
}

/** ACP credentials stay in the agent's own store, using the same launch environment as chat. */
export const makeAcpRegistryAuth = Effect.fn("makeAcpRegistryAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly settings: AcpRegistrySettings;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly onChanged: (authenticated: boolean) => Effect.Effect<void>;
  /** Skip background auth-method discovery (e.g. non-interactive or disabled instances). */
  readonly skipDiscovery?: boolean;
  /** Reuse auth methods already observed during the driver's discovery probe. */
  readonly seededMethods?: {
    readonly get: Effect.Effect<SeededAcpRegistryAuthMethods | null>;
    readonly clear: Effect.Effect<void>;
    readonly generation?: Effect.Effect<number>;
    readonly awaitInitial?: Effect.Effect<void>;
  };
  readonly makeRuntime?: (
    spawn: AcpSessionRuntime.AcpSpawnInput,
  ) => Effect.Effect<Runtime, ProviderSetupError, Scope.Scope>;
}) {
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const crypto = yield* Crypto.Crypto;
  const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  const coordinator = yield* Effect.serviceOption(
    AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
  );
  const agentKey =
    options.settings.source === "local" ? `local:${options.instanceId}` : options.settings.agentId;
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail: formatFailureDetail(detail, cause),
      cause,
    });
  const resolve = catalog
    .resolve(options.settings, options.cwd, stripAcpBridgeEnvironment(options.environment))
    .pipe(
      Effect.mapError((cause) =>
        failure("start", "Could not prepare the selected ACP agent.", cause),
      ),
    );
  const makeRuntime =
    options.makeRuntime ??
    ((spawn) =>
      Effect.gen(function* () {
        const context = yield* Layer.build(
          AcpSessionRuntime.layer({
            spawn,
            cwd: options.cwd,
            authenticateOnAuthRequired: false,
            clientCapabilities: {
              auth: { terminal: Option.isSome(pty) },
              elicitation: { url: {} },
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "t3-code-provider-auth", version: "0.0.0" },
            ...(options.settings.authMethodId
              ? { authMethodId: options.settings.authMethodId }
              : {}),
            ...miniMaxKeySignIn(options.settings, options.environment),
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Layer.succeed(Crypto.Crypto, crypto),
              ),
            ),
          ),
        );
        return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
          Effect.provide(context),
        );
      }).pipe(
        Effect.mapError((cause) =>
          failure("start", "Could not start the selected ACP agent.", cause),
        ),
      ));

  const toProviderAuthMethods = (
    normalized: ReadonlyArray<AcpRegistryProbeAuthMethod>,
  ): ReadonlyArray<ProviderAuthMethod> =>
    normalized
      .filter(
        (method) => method.id.length <= 128 && (method.type !== "terminal" || Option.isSome(pty)),
      )
      .slice(0, 32)
      .map((method) => ({
        id: method.id,
        name: method.name,
        description: method.description,
        type: method.type === "env_var" ? ("credentials" as const) : method.type,
      }));

  let knownMethods:
    | {
        readonly version: string | null;
        readonly generation: number;
        readonly methods: ReadonlyArray<ProviderAuthMethod>;
        readonly expiresAt: number;
      }
    | undefined;
  let discoveryFailureBackoff:
    | {
        readonly version: string | null;
        readonly generation: number;
        readonly consecutiveFailures: number;
        readonly nextRetryAt: number;
        readonly error: ProviderSetupError;
      }
    | undefined;
  let awaitedInitialSeed = false;
  const inFlightDiscoveryRef = yield* Ref.make<
    Option.Option<Deferred.Deferred<ReadonlyArray<ProviderAuthMethod>, ProviderSetupError>>
  >(Option.none());

  const currentCacheGeneration = options.seededMethods?.generation ?? Effect.succeed(0);

  const clearDiscoveredMethods = Effect.sync(() => {
    knownMethods = undefined;
    discoveryFailureBackoff = undefined;
  }).pipe(Effect.andThen(options.seededMethods?.clear ?? Effect.void));

  const discoverMethodsUncoalesced = Effect.scoped(
    Effect.gen(function* () {
      if (!options.settings.enabled || options.skipDiscovery) {
        return [] as ReadonlyArray<ProviderAuthMethod>;
      }
      if (!awaitedInitialSeed && options.seededMethods?.awaitInitial) {
        awaitedInitialSeed = true;
        yield* options.seededMethods.awaitInitial;
      }
      const generation = yield* currentCacheGeneration;
      const inspected = yield* catalog
        .inspect(options.settings, stripAcpBridgeEnvironment(options.environment))
        .pipe(
          Effect.mapError((cause) =>
            failure("methods", "Could not inspect the selected ACP agent.", cause),
          ),
        );
      if (inspected.status !== "ready")
        return yield* failure("methods", "Prepare this ACP agent before signing in.");
      const now = yield* Clock.currentTimeMillis;
      // Reuse earlier discovery for the same registry version, or within the
      // local freshness window for unversioned path overrides (invalidated on
      // explicit cache invalidation).
      if (
        knownMethods !== undefined &&
        knownMethods.generation === generation &&
        (inspected.version !== null
          ? knownMethods.version === inspected.version
          : knownMethods.version === null && now < knownMethods.expiresAt)
      ) {
        return knownMethods.methods;
      }
      const seeded = options.seededMethods ? yield* options.seededMethods.get : null;
      if (
        seeded !== null &&
        (inspected.version !== null
          ? seeded.version === inspected.version
          : seeded.version === null && now - seeded.observedAt < LOCAL_AUTH_METHODS_TTL_MS)
      ) {
        const advertised = toProviderAuthMethods(seeded.methods);
        knownMethods = {
          version: inspected.version,
          generation,
          methods: advertised,
          expiresAt: now + LOCAL_AUTH_METHODS_TTL_MS,
        };
        discoveryFailureBackoff = undefined;
        return advertised;
      }
      if (
        discoveryFailureBackoff !== undefined &&
        discoveryFailureBackoff.generation === generation &&
        discoveryFailureBackoff.version === inspected.version &&
        now < discoveryFailureBackoff.nextRetryAt
      ) {
        return yield* discoveryFailureBackoff.error;
      }
      const resolved = yield* resolve;
      const runtime = yield* makeRuntime(unscopedAcpSpawn(resolved.spawn));
      const initialized = yield* runtime
        .initialize()
        .pipe(
          Effect.mapError((cause) =>
            failure("methods", "Could not discover this agent's sign-in methods.", cause),
          ),
        );
      const advertised = toProviderAuthMethods(
        normalizeAcpRegistryAuthMethods(initialized.authMethods),
      );
      const completedAt = yield* Clock.currentTimeMillis;
      knownMethods = {
        version: inspected.version,
        generation,
        methods: advertised,
        expiresAt: completedAt + LOCAL_AUTH_METHODS_TTL_MS,
      };
      discoveryFailureBackoff = undefined;
      return advertised;
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(failure("methods", "The ACP agent did not advertise sign-in methods in time.")),
    }),
    Effect.tapError((error) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const generation = yield* currentCacheGeneration;
        const inspected = yield* catalog
          .inspect(options.settings, stripAcpBridgeEnvironment(options.environment))
          .pipe(Effect.option);
        const version =
          Option.isSome(inspected) && inspected.value.status === "ready"
            ? inspected.value.version
            : null;
        const consecutiveFailures =
          discoveryFailureBackoff?.version === version &&
          discoveryFailureBackoff.generation === generation
            ? discoveryFailureBackoff.consecutiveFailures + 1
            : 1;
        const backoffMs = Math.min(
          AUTH_DISCOVERY_FAILURE_BASE_MS * 2 ** (consecutiveFailures - 1),
          AUTH_DISCOVERY_FAILURE_MAX_MS,
        );
        discoveryFailureBackoff = {
          version,
          generation,
          consecutiveFailures,
          nextRetryAt: now + backoffMs,
          error,
        };
      }),
    ),
  );

  const discoverMethods = Effect.suspend(() =>
    Ref.modify(
      inFlightDiscoveryRef,
      (
        inFlight,
      ): readonly [
        {
          readonly owner: boolean;
          readonly completion: Deferred.Deferred<
            ReadonlyArray<ProviderAuthMethod>,
            ProviderSetupError
          >;
        },
        Option.Option<Deferred.Deferred<ReadonlyArray<ProviderAuthMethod>, ProviderSetupError>>,
      ] => {
        if (Option.isSome(inFlight)) {
          return [{ owner: false, completion: inFlight.value }, inFlight];
        }
        const completion = Deferred.makeUnsafe<
          ReadonlyArray<ProviderAuthMethod>,
          ProviderSetupError
        >();
        return [{ owner: true, completion }, Option.some(completion)];
      },
    ).pipe(
      Effect.flatMap(({ owner, completion }) => {
        if (!owner) {
          return Deferred.await(completion);
        }
        return discoverMethodsUncoalesced.pipe(
          Effect.onExit((exit) =>
            Ref.update(inFlightDiscoveryRef, (current) =>
              Option.isSome(current) && current.value === completion ? Option.none() : current,
            ).pipe(Effect.andThen(Deferred.done(completion, exit))),
          ),
        );
      }),
    ),
  );

  const methods = Option.isSome(coordinator)
    ? coordinator.value
        .runBackgroundProbe(agentKey, discoverMethods)
        .pipe(
          Effect.flatMap((result) =>
            Option.isSome(result)
              ? Effect.succeed(result.value)
              : Effect.fail(
                  failure(
                    "methods",
                    "Sign-in discovery was interrupted by an active provider session. Try again.",
                  ),
                ),
          ),
        )
    : discoverMethods;

  const authenticate = (methodId: string, context: ProviderAuthFlow.ProviderAuthFlowContext) =>
    Effect.gen(function* () {
      if (!options.settings.enabled)
        return yield* failure("start", "Enable this provider before signing in.");
      const login = Effect.scoped(
        Effect.gen(function* () {
          const resolved = yield* resolve;
          const runtimeScope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(runtimeScope, Exit.void));
          const runtime = yield* makeRuntime(unscopedAcpSpawn(resolved.spawn)).pipe(
            Effect.provideService(Scope.Scope, runtimeScope),
          );
          yield* runtime.handleElicitation((request) =>
            Effect.gen(function* () {
              if (
                request.mode !== "url" ||
                !("url" in request) ||
                !("elicitationId" in request) ||
                typeof request.url !== "string" ||
                typeof request.elicitationId !== "string"
              )
                return { action: "decline" } as const;
              const url = normalizeAcpRegistryWebUrl(request.url);
              const id = request.elicitationId.trim();
              if (!url || !id || id.length > 128) return { action: "decline" } as const;
              const consent = yield* Deferred.make<boolean>();
              yield* context.setInteraction(
                { type: "browser", id, url, requiresConsent: true },
                (response) =>
                  response.type === "browser"
                    ? Deferred.succeed(consent, response.action === "accept").pipe(Effect.asVoid)
                    : Effect.void,
              );
              return (yield* Deferred.await(consent))
                ? ({ action: "accept" } as const)
                : ({ action: "decline" } as const);
            }),
          );
          const initialized = yield* runtime
            .initialize()
            .pipe(
              Effect.mapError((cause) =>
                failure("start", "Could not initialize the selected ACP agent.", cause),
              ),
            );
          const method = initialized.authMethods?.find((method) => method.id === methodId);
          if (!method)
            return yield* failure("start", "The agent no longer advertises this sign-in method.");
          if (method.type === "terminal") {
            yield* Scope.close(runtimeScope, Exit.void);
            if (Option.isNone(pty))
              return yield* failure(
                "start",
                "Interactive provider login is unavailable on this environment.",
              );
            const { exitCode, lastLines } = yield* runSignInTerminal({
              pty: pty.value,
              instanceId: options.instanceId,
              command: (resolved.launcher ?? resolved.spawn).command,
              args: [...(resolved.launcher ?? resolved.spawn).args, ...(method.args ?? [])],
              cwd: options.cwd,
              env: stripAcpBridgeEnvironment({
                ...options.environment,
                ...resolved.spawn.env,
                ...method.env,
              }),
              context,
            }).pipe(Effect.scoped);
            if (exitCode !== 0) {
              const printed = lastLines.join(" ");
              const detail =
                printed.length > MAX_ERROR_MESSAGE_LENGTH
                  ? `…${printed.slice(-MAX_ERROR_MESSAGE_LENGTH).trimStart()}`
                  : printed;
              return yield* failure(
                "start",
                appendDetail("The provider login command did not finish successfully.", detail),
              );
            }
            // Terminal login is a separate invocation. Reconnect after it exits so
            // the ACP process reads the credentials its login command persisted.
            const verifiedRuntime = yield* makeRuntime(unscopedAcpSpawn(resolved.spawn));
            yield* context.verifying;
            yield* verifiedRuntime
              .start()
              .pipe(
                Effect.mapError((cause) =>
                  failure(
                    "verify",
                    "The provider could not create a session after terminal sign-in.",
                    cause,
                  ),
                ),
              );
          } else {
            if (method.type === undefined || method.type === "agent") {
              if (!runtime.authenticate)
                return yield* failure(
                  "start",
                  "This runtime does not support explicit ACP sign-in.",
                );
              yield* runtime
                .authenticate(methodId)
                .pipe(
                  Effect.mapError((cause) =>
                    failure("start", "The ACP agent could not complete sign-in.", cause),
                  ),
                );
            }
            // Legacy env_var methods use the secret-backed environment fields in
            // provider settings. Never send their ID to authenticate.
            yield* context.verifying;
            yield* runtime
              .start()
              .pipe(
                Effect.mapError((cause) =>
                  failure(
                    "verify",
                    "The provider could not create a session after sign-in.",
                    cause,
                  ),
                ),
              );
          }
        }),
      );
      yield* Option.isSome(coordinator)
        ? coordinator.value.withForegroundStartup(agentKey, login)
        : login;
      yield* options.onChanged(true);
    });
  const logout = Effect.scoped(
    Effect.gen(function* () {
      const resolved = yield* resolve;
      const runtime = yield* makeRuntime(unscopedAcpSpawn(resolved.spawn));
      yield* runtime.logout.pipe(
        Effect.mapError((cause) =>
          failure(
            "logout",
            "This ACP agent could not sign out. It may not advertise logout support.",
            cause,
          ),
        ),
      );
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "60 seconds",
      orElse: () =>
        Effect.fail(failure("logout", "The ACP agent did not finish signing out in time.")),
    }),
  );
  const signOut = (
    Option.isSome(coordinator) ? coordinator.value.withForegroundStartup(agentKey, logout) : logout
  ).pipe(Effect.andThen(options.onChanged(false)));
  const flow = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    // ACP doesn't advertise its credential scope. Conservatively treat all
    // instances of the same agent on this environment as sharing credentials.
    credentialBinding: { owner: "provider", key: `acp:${agentKey}` },
    methods,
    ...(options.settings.authMethodId ? { defaultMethodId: options.settings.authMethodId } : {}),
    authenticate,
    logout: signOut,
  });
  return {
    ...flow,
    invalidate: clearDiscoveredMethods.pipe(Effect.andThen(flow.invalidate ?? Effect.void)),
  };
});
