import {
  type AuthEnvironmentScope,
  AuthSessionState,
  EnvironmentAuthInvalidError,
  type EnvironmentId,
  EnvironmentOperationForbiddenError,
  EnvironmentScopeRequiredError,
  type ServerConfig,
  sessionGrantsScope,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient } from "effect/http";
import { AsyncResult, Atom } from "effect/reactivity";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import type { PreparedConnection } from "../connection/model.ts";
import { connectionOwnerAccess } from "../connection/presentation.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  RemoteEnvironmentAuthFetchError,
  RemoteEnvironmentAuthUndeclaredStatusError,
} from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { managedRelaySessionAtom } from "../relay/managedRelayState.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { followStreamInEnvironment } from "./environmentStreams.ts";

/** @public Required to name the error in consumers' inferred session results. */
export class SessionHttpClientUnavailable extends Data.TaggedError(
  "SessionHttpClientUnavailable",
) {}

function initialConfigOption<E>(
  initialConfig: Effect.Effect<ServerConfig, E>,
): Effect.Effect<Option.Option<ServerConfig>> {
  return initialConfig.pipe(
    Effect.asSome,
    Effect.catch((error) =>
      Effect.logWarning("Could not load the initial environment configuration.").pipe(
        Effect.annotateLogs({ ...safeErrorLogAttributes(error) }),
        Effect.as(Option.none<ServerConfig>()),
      ),
    ),
  );
}

// Bounded so a wedged environment cannot pin the permissions check (and with it
// the settings UI) in a loading state for long.
const DEFAULT_SESSION_STATE_TIMEOUT_MS = 6_000;
const SESSION_STATE_RETRY_BASE_MS = 2_000;
const SESSION_STATE_RETRY_MAX_MS = 60_000;

const isSessionRejectionError = Schema.is(
  Schema.Union([
    EnvironmentAuthInvalidError,
    EnvironmentScopeRequiredError,
    EnvironmentOperationForbiddenError,
  ]),
);
const isSessionResponse = Schema.is(AuthSessionState);

/**
 * True only when the host said no: its session lacks the scope, or it rejected the credential.
 * A lookup that is still pending or failed on the network is not a denial.
 */
export function sessionDeniesScope(
  result: AsyncResult.AsyncResult<AuthSessionState, unknown>,
  scope: AuthEnvironmentScope,
): boolean {
  if (result._tag === "Success") return !sessionGrantsScope(result.value, scope);
  return result._tag === "Failure" && isSessionRejection(result.cause);
}

/**
 * True when the lookup failed, the host did not say no, and there is no earlier answer to go
 * by: the request did not get through, or the host could not answer it (an older host, asked
 * inside an encrypted connection). The lookup retries by itself. Until it answers, nothing that
 * needs a scope is enabled, so a client says so instead of looking read-only.
 */
export function sessionLookupFailed(
  result: AsyncResult.AsyncResult<AuthSessionState, unknown>,
): boolean {
  return result._tag === "Failure" && !isSessionRejection(result.cause);
}

/** Why an action is off while the host has not said what this client may do: not a refusal. */
export const NO_SCOPE_ANSWER_MESSAGE = "No answer from this computer yet. Try again in a moment.";

function isSessionRejection(cause: Cause.Cause<unknown>): boolean {
  const error = Option.getOrNull(Cause.findErrorOption(cause));
  if (error instanceof RemoteEnvironmentAuthUndeclaredStatusError) {
    return error.status === 401 || error.status === 403;
  }
  // A twice-rejected relay credential arrives wrapping the `authenticated: false` response.
  if (error instanceof RemoteEnvironmentAuthFetchError) return isSessionResponse(error.cause);
  return isSessionRejectionError(error);
}

/**
 * Read the granted scopes of this client's session on one environment via its
 * `/api/auth/session` endpoint, using the connection's authentication method
 * and refreshing relay credentials when needed.
 */
export const fetchEnvironmentSessionState = Effect.fn(
  "clientRuntime.state.fetchEnvironmentSessionState",
)(function* (input: {
  readonly prepared: PreparedConnection;
  readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]
  >;
  readonly timeoutMs?: number;
}) {
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    ...input,
    group: "auth",
    method: "GET",
    url: (urls) => urls.session(),
    timeoutMs: input.timeoutMs ?? DEFAULT_SESSION_STATE_TIMEOUT_MS,
    request: ({ client, headers }) => client.session({ headers }),
    // This endpoint returns 200 with authenticated:false for expired credentials.
    isUnauthorizedResponse: (response) => !response.authenticated,
  });
});

function makeEnvironmentSessionAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const initialConfigAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      followStreamInEnvironment(
        environmentId,
        Stream.unwrap(
          EnvironmentSupervisor.EnvironmentSupervisor.pipe(
            Effect.map((supervisor) =>
              SubscriptionRef.changes(supervisor.session).pipe(
                Stream.mapEffect(
                  Option.match({
                    onNone: () => Effect.succeed(Option.none<ServerConfig>()),
                    onSome: (session) => initialConfigOption(session.initialConfig),
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
      { initialValue: Option.none() },
    ),
  );

  // This is only the bootstrap config captured when a transport session is
  // established. Consumers that need current provider/settings state must use
  // createServerEnvironmentAtoms(...).configValueAtom instead.
  const initialConfigValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ServerConfig | null =>
      Option.getOrNull(
        Option.getOrElse(AsyncResult.value(get(initialConfigAtom(environmentId))), () =>
          Option.none(),
        ),
      ),
    ).pipe(Atom.withLabel(`environment-config-value:${environmentId}`)),
  );

  const preparedConnectionAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      followStreamInEnvironment(
        environmentId,
        Stream.unwrap(
          EnvironmentSupervisor.EnvironmentSupervisor.pipe(
            Effect.map((supervisor) => SubscriptionRef.changes(supervisor.prepared)),
          ),
        ),
      ),
      { initialValue: Option.none<PreparedConnection>() },
    ),
  );

  const preparedConnectionValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.getOrElse(AsyncResult.value(get(preparedConnectionAtom(environmentId))), () =>
        Option.none<PreparedConnection>(),
      ),
    ).pipe(Atom.withLabel(`environment-prepared-connection:${environmentId}`)),
  );

  // What owner-only actions the live connection offers, from its own config and login.
  const ownerAccessAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      connectionOwnerAccess(
        get(initialConfigValueAtom(environmentId)),
        Option.getOrNull(get(preparedConnectionValueAtom(environmentId))),
      ),
    ).pipe(Atom.withLabel(`environment-owner-access:${environmentId}`)),
  );

  const transportSessionAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      followStreamInEnvironment(
        environmentId,
        Stream.unwrap(
          EnvironmentSupervisor.EnvironmentSupervisor.pipe(
            Effect.map((supervisor) =>
              SubscriptionRef.changes(supervisor.session).pipe(
                Stream.map(Option.map((session) => ({ supervisor, session }))),
              ),
            ),
          ),
        ),
      ),
      { initialValue: Option.none() },
    ),
  );

  // Which saved login the environment connects with, and whether that login was turned away.
  // Pairing again or a changed saved computer makes a new supervisor.
  const loginAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      followStreamInEnvironment(
        environmentId,
        Stream.unwrap(
          EnvironmentSupervisor.EnvironmentSupervisor.pipe(
            Effect.map((supervisor) =>
              SubscriptionRef.changes(supervisor.state).pipe(
                Stream.map(
                  ({ phase, lastFailure }) =>
                    phase === "blocked" &&
                    (lastFailure?.reason === "authentication" ||
                      lastFailure?.reason === "permission"),
                ),
                Stream.changes,
                Stream.map((refused) => ({ supervisor, refused })),
              ),
            ),
          ),
        ),
      ),
    ),
  );

  interface SessionAnswer {
    readonly session: AuthSessionState;
    readonly at: number;
    /** The login whose connection was asked. */
    readonly supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
    /** The T3 Connect account the connection used, if it used one. */
    readonly account: string | null;
  }

  /**
   * What the host last said this client may do. A lookup that fails on the network keeps that
   * answer, so a weak connection does not take controls away; the host still checks every
   * request. A refusal, a sign-out, another account or another login ends it at once.
   */
  const sessionStateAtom = Atom.family((environmentId: EnvironmentId) => {
    let consecutiveFailures = 0;
    let backoffConnection: RpcSession | null = null;
    let answer: SessionAnswer | null = null;
    const lookupAtom = runtime
      .atom((get) => {
        const prepared = Option.getOrNull(get(preparedConnectionValueAtom(environmentId)));
        // Fetch anew for every live socket, even if its prepared identity is
        // unchanged. A mid-reconnect failure must not leave the chat read-only.
        const connection = AsyncResult.getOrElse(get(transportSessionAtom(environmentId)), () =>
          Option.none(),
        );
        if (prepared === null || Option.isNone(connection)) {
          return Effect.never;
        }
        const { supervisor, session: liveSession } = connection.value;
        if (liveSession !== backoffConnection) {
          backoffConnection = liveSession;
          consecutiveFailures = 0;
        }
        const usesAccount =
          prepared.target._tag === "RelayConnectionTarget" ||
          prepared.httpAuthorization?._tag === "Dpop";
        const account = usesAccount ? (get(managedRelaySessionAtom)?.accountId ?? null) : null;
        return Effect.gen(function* () {
          const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
          const remoteAuthorization = yield* Effect.serviceOption(
            RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
          );
          const client = yield* Effect.serviceOption(HttpClient.HttpClient);
          if (Option.isNone(client)) return yield* new SessionHttpClientUnavailable();
          return yield* fetchEnvironmentSessionState({
            prepared,
            signer,
            remoteAuthorization,
          }).pipe(Effect.provideService(HttpClient.HttpClient, client.value));
        }).pipe(
          Effect.tap((session) =>
            Effect.map(Clock.currentTimeMillis, (at) => {
              consecutiveFailures = 0;
              answer = { session, at, supervisor, account };
            }),
          ),
          Effect.tapCause((cause) => {
            if (isSessionRejection(cause)) answer = null;
            return Effect.void;
          }),
          Effect.tapError(() => {
            const delayMs = Math.min(
              SESSION_STATE_RETRY_BASE_MS * 2 ** consecutiveFailures,
              SESSION_STATE_RETRY_MAX_MS,
            );
            consecutiveFailures += 1;
            return Effect.sleep(delayMs).pipe(
              Effect.andThen(Effect.sync(() => get.refreshSelf())),
              Effect.forkScoped,
            );
          }),
        );
      })
      .pipe(
        Atom.swr({ staleTime: 30_000, revalidateOnMount: true }),
        Atom.setIdleTTL(5 * 60_000),
        Atom.withLabel(`environment-session-lookup:${environmentId}`),
      );
    type Result = AsyncResult.AsyncResult<AuthSessionState, Atom.Failure<typeof lookupAtom>>;
    return Atom.transform(lookupAtom, (get): Result => {
      const login = Option.getOrNull(AsyncResult.value(get(loginAtom(environmentId))));
      const lookup = get(lookupAtom);
      const waiting = lookup.waiting;
      const account = get(managedRelaySessionAtom)?.accountId ?? null;
      if (
        answer !== null &&
        ((login?.refused === true && login.supervisor === answer.supervisor) ||
          (answer.account !== null && answer.account !== account))
      ) {
        answer = null;
      }
      // An answer of another login is only left out, not dropped: the lookup and the login arrive
      // on their own, and an answer can be here before the login it belongs to.
      if (answer !== null && (login === null || login.supervisor === answer.supervisor)) {
        return AsyncResult.success(answer.session, { waiting, timestamp: answer.at });
      }
      return lookup._tag === "Failure"
        ? AsyncResult.failure(lookup.cause, { waiting })
        : AsyncResult.initial(waiting);
    }).pipe(
      Atom.setIdleTTL(5 * 60_000),
      Atom.withLabel(`environment-session-state:${environmentId}`),
    );
  });

  const sessionStateValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): AuthSessionState | null =>
        Option.getOrNull(AsyncResult.value(get(sessionStateAtom(environmentId)))) ?? null,
    ).pipe(Atom.withLabel(`environment-session-state-value:${environmentId}`)),
  );

  return {
    initialConfigAtom,
    initialConfigValueAtom,
    ownerAccessAtom,
    preparedConnectionAtom,
    preparedConnectionValueAtom,
    sessionStateAtom,
    sessionStateValueAtom,
  };
}

const sessionAtomsByRuntime = new WeakMap<object, ReturnType<typeof makeEnvironmentSessionAtoms>>();

/** Commands and UI share one session fetch and the same reconnect invalidation. */
export function createEnvironmentSessionAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
): ReturnType<typeof makeEnvironmentSessionAtoms<R, E>> {
  const existing = sessionAtomsByRuntime.get(runtime);
  if (existing) return existing as ReturnType<typeof makeEnvironmentSessionAtoms<R, E>>;
  const atoms = makeEnvironmentSessionAtoms(runtime);
  sessionAtomsByRuntime.set(runtime, atoms);
  return atoms;
}
