import { bootstrapRemoteBearerSession } from "@t3tools/client-runtime/authorization";
import type { RemoteEnvironmentRequestError } from "@t3tools/client-runtime/rpc";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as DesktopBackendPool from "./DesktopBackendPool.ts";

// A loopback /oauth/token exchange can fail transiently while the backend
// settles (a 502-504, a refused or reset connection, a timeout). Retry those
// for as long as the renderer's own bootstrap does; a rejected credential or a
// server error is final.
// Each /oauth/token attempt may take 10 s, so a backend busy after ready needs several attempts.
const BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT = Duration.seconds(60);
const BOOTSTRAP_TRANSIENT_RETRY_INITIAL_INTERVAL = Duration.millis(50);
const BOOTSTRAP_TRANSIENT_RETRY_MAX_INTERVAL = Duration.millis(500);
const BOOTSTRAP_TRANSIENT_RETRY_SCHEDULE = Schedule.exponential(
  BOOTSTRAP_TRANSIENT_RETRY_INITIAL_INTERVAL,
).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, BOOTSTRAP_TRANSIENT_RETRY_MAX_INTERVAL)),
  ),
);
// Renew a little early, so a token handed out now is still good when it arrives.
const RENEW_BEFORE_END_MS = 60_000;
const SESSION_VERIFY_TIMEOUT = Duration.seconds(3);
const VERIFIED_GOOD_COOLDOWN_MS = 5_000;
const RE_SIGN_IN_COOLDOWN_MS = 30_000;
const TRANSIENT_BOOTSTRAP_STATUS_CODES = new Set([502, 503, 504]);

const isTransientBearerBootstrapError = (error: RemoteEnvironmentRequestError): boolean => {
  switch (error._tag) {
    case "RemoteEnvironmentAuthFetchError":
    case "RemoteEnvironmentAuthTimeoutError":
      return true;
    case "RemoteEnvironmentAuthUndeclaredStatusError":
      return TRANSIENT_BOOTSTRAP_STATUS_CODES.has(error.status);
    default:
      return false;
  }
};

export class DesktopLocalEnvironmentAuthBackendNotConfiguredError extends Schema.TaggedError<DesktopLocalEnvironmentAuthBackendNotConfiguredError>()(
  "DesktopLocalEnvironmentAuthBackendNotConfiguredError",
  {},
) {
  override get message(): string {
    return "SSHCode is not running on this computer yet. Try again in a moment.";
  }
}

export class DesktopLocalEnvironmentAuthSessionBootstrapError extends Schema.TaggedError<DesktopLocalEnvironmentAuthSessionBootstrapError>()(
  "DesktopLocalEnvironmentAuthSessionBootstrapError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The app could not sign in to SSHCode on this computer. Quit SSHCode and open it again.";
  }
}

export const DesktopLocalEnvironmentAuthError = Schema.Union([
  DesktopLocalEnvironmentAuthBackendNotConfiguredError,
  DesktopLocalEnvironmentAuthSessionBootstrapError,
]);
export type DesktopLocalEnvironmentAuthError = typeof DesktopLocalEnvironmentAuthError.Type;

export class DesktopLocalEnvironmentAuth extends Context.Service<
  DesktopLocalEnvironmentAuth,
  {
    readonly getBearerToken: Effect.Effect<string, DesktopLocalEnvironmentAuthError>;
    /** Drops a token the server refused, so the next `getBearerToken` signs in again. */
    readonly forgetBearerToken: (token: string) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/backend/DesktopLocalEnvironmentAuth") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const httpClient = yield* HttpClient.HttpClient;
  // Keyed by the primary backend's pid: the owner session (E0o) lives in that
  // process's memory, so a restarted backend needs a fresh exchange. So does
  // one that runs longer than the session it gave out.
  const tokenRef = yield* Ref.make(
    Option.none<{
      readonly pid: number | undefined;
      readonly token: string;
      readonly renewAtMs: number;
      readonly verifiedAtMs?: number;
    }>(),
  );
  const lastReSignInRef = yield* Ref.make(
    Option.none<{ readonly pid: number | undefined; readonly atMs: number }>(),
  );
  const lastRejectedBootstrapRef = yield* Ref.make(
    Option.none<{ readonly pid: number | undefined; readonly atMs: number }>(),
  );
  const mutex = yield* Semaphore.make(1);

  const verifySessionStatus = (httpBaseUrl: URL, token: string) =>
    Effect.gen(function* () {
      const request = HttpClientRequest.get(new URL("/api/auth/session", httpBaseUrl).href).pipe(
        HttpClientRequest.bearerToken(token),
      );
      const response = yield* httpClient.execute(request);
      if (response.status !== 200) return "unknown" as const;
      const body: unknown = yield* response.json;
      if (
        typeof body === "object" &&
        body !== null &&
        "authenticated" in body &&
        typeof body.authenticated === "boolean"
      ) {
        return body.authenticated ? ("authenticated" as const) : ("refused" as const);
      }
      return "unknown" as const;
    }).pipe(
      Effect.timeout(SESSION_VERIFY_TIMEOUT),
      Effect.orElseSucceed(() => "unknown" as const),
    );

  const getBearerToken = mutex
    .withPermits(1)(
      Effect.gen(function* () {
        const instances = yield* pool.list;
        const primary = instances.find((instance) => instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
        if (primary === undefined) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        // Never send the bootstrap token until the spawned child has proven it owns the port.
        let snapshot = yield* primary.snapshot;
        if (!snapshot.ready) {
          const ready = yield* primary.waitForReady(BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT);
          if (!ready) {
            return yield* new DesktopLocalEnvironmentAuthSessionBootstrapError({
              cause: new Error("Local backend did not prove readiness before auth bootstrap."),
            });
          }
          snapshot = yield* primary.snapshot;
        }
        const pid = Option.getOrUndefined(snapshot.activePid);
        const cached = yield* Ref.get(tokenRef);
        const nowMs = yield* Clock.currentTimeMillis;
        if (Option.isSome(cached) && cached.value.pid === pid && nowMs < cached.value.renewAtMs) {
          return cached.value.token;
        }

        const rejected = yield* Ref.get(lastRejectedBootstrapRef);
        if (
          Option.isSome(rejected) &&
          rejected.value.pid === pid &&
          nowMs - rejected.value.atMs < RE_SIGN_IN_COOLDOWN_MS
        ) {
          return yield* new DesktopLocalEnvironmentAuthSessionBootstrapError({
            cause: new Error("Local backend recently rejected the desktop bootstrap credential."),
          });
        }

        const configOption = yield* primary.currentConfig;
        if (Option.isNone(configOption)) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        const config = configOption.value;
        // A backend launched with the desktop secret accepts the current
        // window's token, not the one frozen into its launch config; this
        // exchange can run long after launch (e.g. after a suspend).
        const secret = config.bootstrap.desktopBootstrapSecret;
        const credential =
          secret === undefined
            ? config.bootstrap.desktopBootstrapToken
            : currentDesktopBootstrapToken(secret, nowMs);
        if (!credential) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        const session = yield* bootstrapRemoteBearerSession({
          httpBaseUrl: config.httpBaseUrl.href,
          credential,
          clientMetadata: {
            label: "SSHCode Desktop",
            deviceType: "desktop",
          },
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.retry({
            while: isTransientBearerBootstrapError,
            schedule: BOOTSTRAP_TRANSIENT_RETRY_SCHEDULE,
          }),
          Effect.tapError((cause) =>
            isTransientBearerBootstrapError(cause)
              ? Effect.void
              : Ref.set(lastRejectedBootstrapRef, Option.some({ pid, atMs: nowMs })),
          ),
          // Bounds the attempts and any request still in flight at the deadline.
          Effect.timeout(BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT),
          Effect.mapError(
            (cause) =>
              new DesktopLocalEnvironmentAuthSessionBootstrapError({
                cause,
              }),
          ),
        );
        yield* Ref.set(lastRejectedBootstrapRef, Option.none());
        yield* Ref.set(
          tokenRef,
          Option.some({
            pid,
            token: session.access_token,
            renewAtMs: nowMs + session.expires_in * 1_000 - RENEW_BEFORE_END_MS,
          }),
        );
        return session.access_token;
      }),
    )
    .pipe(Effect.withSpan("desktop.localEnvironmentAuth.getBearerToken"));

  const forgetBearerToken = (token: string) =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        const instances = yield* pool.list;
        const primary = instances.find((instance) => instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
        if (primary === undefined) return;
        const snapshot = yield* primary.snapshot;
        if (!snapshot.ready) return;
        const configOption = yield* primary.currentConfig;
        if (Option.isNone(configOption)) return;

        const pid = Option.getOrUndefined(snapshot.activePid);
        const cached = yield* Ref.get(tokenRef);
        const nowMs = yield* Clock.currentTimeMillis;
        if (
          Option.isNone(cached) ||
          cached.value.token !== token ||
          cached.value.pid !== pid ||
          nowMs >= cached.value.renewAtMs
        ) {
          return;
        }
        if (
          cached.value.verifiedAtMs !== undefined &&
          nowMs - cached.value.verifiedAtMs < VERIFIED_GOOD_COOLDOWN_MS
        ) {
          return;
        }
        const lastReSignIn = yield* Ref.get(lastReSignInRef);
        if (
          Option.isSome(lastReSignIn) &&
          lastReSignIn.value.pid === pid &&
          nowMs - lastReSignIn.value.atMs < RE_SIGN_IN_COOLDOWN_MS
        ) {
          return;
        }

        const status = yield* verifySessionStatus(
          configOption.value.httpBaseUrl,
          cached.value.token,
        );
        if (status === "authenticated") {
          yield* Ref.set(tokenRef, Option.some({ ...cached.value, verifiedAtMs: nowMs }));
          return;
        }
        if (status === "refused") {
          yield* Ref.set(lastReSignInRef, Option.some({ pid, atMs: nowMs }));
          yield* Ref.set(tokenRef, Option.none());
        }
      }),
    );

  return DesktopLocalEnvironmentAuth.of({ getBearerToken, forgetBearerToken });
});

export const layer = Layer.effect(DesktopLocalEnvironmentAuth, make);
