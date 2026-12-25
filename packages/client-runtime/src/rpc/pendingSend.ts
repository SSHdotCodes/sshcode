import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { EnvironmentRpcUnavailableError, isRpcClientError } from "./client.ts";
import type { RpcSession } from "./session.ts";

const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);

const unavailable = (message: string) =>
  Effect.flatMap(EnvironmentSupervisor, ({ target }) =>
    Effect.fail(
      new EnvironmentRpcUnavailableError({
        environmentId: target.environmentId,
        message: `${target.label} ${message}`,
      }),
    ),
  );

const SEND_ACK_DEADLINE = "60 seconds";
const sendTimedOut = () => unavailable("did not confirm the message within 60 seconds.");

export const withSendTimeout = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: SEND_ACK_DEADLINE,
      orElse: sendTimedOut,
    }),
  );

/** Wait only for a validated session. A stopped environment releases the composer immediately. */
export const awaitSendSession = Effect.fn("EnvironmentRpc.awaitSendSession")(function* (
  previous?: RpcSession,
) {
  const supervisor = yield* EnvironmentSupervisor;
  const session = yield* SubscriptionRef.get(supervisor.session);
  if (Option.isSome(session) && session.value !== previous) return session.value;
  const state = yield* SubscriptionRef.get(supervisor.state);
  if (!state.desired || state.phase === "blocked") return yield* unavailable("is not connected.");
  if ((state.phase === "backoff" || state.phase === "offline") && !previous)
    yield* supervisor.retryNow;
  const next = yield* Effect.raceFirst(
    SubscriptionRef.changes(supervisor.session).pipe(
      Stream.filter(Option.isSome),
      Stream.map((candidate) => candidate.value),
      Stream.filter((candidate) => candidate !== previous),
      Stream.runHead,
    ),
    SubscriptionRef.changes(supervisor.state).pipe(
      Stream.filter(
        (value) => !value.desired || value.phase === "blocked" || value.phase === "available",
      ),
      Stream.runHead,
      Effect.as(Option.none<RpcSession>()),
    ),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "5 minutes",
      orElse: () => unavailable("did not reconnect within 5 minutes."),
    }),
  );
  return Option.isSome(next) ? next.value : yield* unavailable("is not connected.");
});

/** Call only with an exact payload bearing a server-replayable command or message ID. */
export const sendWithSocketRecovery = Effect.fn("EnvironmentRpc.sendWithSocketRecovery")(function* <
  A,
  E,
  R,
>(operation: Effect.Effect<A, E, R>) {
  const supervisor = yield* EnvironmentSupervisor;
  let session = yield* awaitSendSession();
  let replayedMissingReceipt = false;
  for (let resends = 0; ; resends++) {
    const exit = yield* Effect.exit(operation.pipe(Effect.timeoutOption(SEND_ACK_DEADLINE)));
    if (Exit.isSuccess(exit)) {
      if (Option.isSome(exit.value)) return exit.value.value;
      if (replayedMissingReceipt) {
        return yield* unavailable("did not confirm the message after retrying.");
      }
      if (resends >= 2) return yield* sendTimedOut();
      // Heartbeats and other RPCs may still work when only this reply went missing.
      // Retry the same command once, even if the supervisor keeps this session, or
      // wait for an in-progress reconnect if the socket dropped while awaiting ack.
      const current = yield* SubscriptionRef.get(supervisor.session);
      if (Option.isNone(current)) {
        const replacement = yield* awaitSendSession(session).pipe(Effect.option);
        if (Option.isNone(replacement)) return yield* sendTimedOut();
        replayedMissingReceipt = true;
        session = replacement.value;
        continue;
      }
      replayedMissingReceipt = true;
      session = current.value;
      continue;
    }
    const current = yield* SubscriptionRef.get(supervisor.session);
    const lost =
      Cause.hasInterruptsOnly(exit.cause) ||
      exit.cause.reasons.some(
        (reason) =>
          reason._tag === "Fail" &&
          // Unavailable on a session that is still published: a phone waited for the answer in vain.
          (isRpcClientError(reason.error) || isUnavailable(reason.error)),
      );
    if (!lost || resends >= 2) return yield* Effect.failCause(exit.cause);
    // A protocol error can leave this very socket live. A successful probe makes
    // the original error actionable immediately. A failed probe proves the socket
    // is dead, so wait for the replacement session instead of re-sending on it.
    if (Option.getOrUndefined(current) === session) {
      const probeResult = yield* Effect.raceFirst(
        session.probe.pipe(
          Effect.as("healthy" as const),
          Effect.orElseSucceed(() => "failed" as const),
        ),
        SubscriptionRef.changes(supervisor.session).pipe(
          Stream.filter((candidate) => Option.getOrUndefined(candidate) !== session),
          Stream.runHead,
          Effect.as("replaced" as const),
        ),
      ).pipe(
        Effect.timeoutOrElse({
          duration: "3 seconds",
          orElse: () => Effect.succeed("timeout" as const),
        }),
      );
      if (Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.session)) === session) {
        if (probeResult === "healthy") return yield* Effect.failCause(exit.cause);
        yield* supervisor.retryNow;
        if (probeResult === "failed") {
          const replacement = yield* awaitSendSession(session).pipe(Effect.option);
          if (Option.isNone(replacement)) return yield* Effect.failCause(exit.cause);
          session = replacement.value;
          continue;
        }
        // The supervisor can confirm this slow socket and keep it. Reuse the
        // exact identified payload on whichever session it currently publishes.
        session = yield* awaitSendSession();
        continue;
      }
    }
    // Preserve the request failure when the user elects to disconnect.
    const replacement = yield* awaitSendSession(session).pipe(Effect.option);
    if (Option.isNone(replacement)) return yield* Effect.failCause(exit.cause);
    session = replacement.value;
  }
});

/**
 * `sendWithSocketRecovery` for a Stop: one the connection drops under is sent again once it is
 * back, while one pressed without a connection says so at once instead of waiting for minutes.
 */
export const sendStopWithSocketRecovery = Effect.fn("EnvironmentRpc.sendStopWithSocketRecovery")(
  function* <A, E, R>(operation: Effect.Effect<A, E, R>) {
    const { session } = yield* EnvironmentSupervisor;
    if (Option.isNone(yield* SubscriptionRef.get(session)))
      return yield* unavailable("is not connected.");
    return yield* sendWithSocketRecovery(operation);
  },
);
