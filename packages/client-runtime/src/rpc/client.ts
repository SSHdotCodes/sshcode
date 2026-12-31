import {
  EnvironmentAuthorizationError,
  GitCommandError,
  clientRpcRequiredScopes,
  authScopeRequiredResponse,
  type EnvironmentId,
  type ClientGuardedRpcTag,
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
} from "@t3tools/contracts";
import type * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RpcClient, RpcClientError, type Rpc, type RpcGroup } from "effect/rpc";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { ConnectionTimings } from "../connection/timings.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { legacyEditChecks } from "./legacyEdits.ts";
import type { RpcSession } from "../rpc/session.ts";

export class EnvironmentRpcUnavailableError extends Schema.TaggedError<EnvironmentRpcUnavailableError>()(
  "EnvironmentRpcUnavailableError",
  {
    environmentId: Schema.String,
    message: Schema.String,
    /** Nothing left this device, so the request cannot have arrived. */
    notSent: Schema.optionalKey(Schema.Literal(true)),
  },
) {}

export interface EnvironmentRpcRequestObservation {
  readonly environmentId: string;
  readonly method: string;
}

export class EnvironmentRpcRequestObserver extends Context.Reference<{
  readonly observe: (
    request: EnvironmentRpcRequestObservation,
  ) => Effect.Effect<Effect.Effect<void>>;
}>("@t3tools/client-runtime/rpc/EnvironmentRpcRequestObserver", {
  defaultValue: () => ({
    observe: () => Effect.succeed(Effect.void),
  }),
}) {}

export type EnvironmentRpcTag = keyof WsRpcProtocolClient & string;
type RpcMethod<TTag extends EnvironmentRpcTag> = WsRpcProtocolClient[TTag];

export type EnvironmentSubscriptionRpcTag =
  | typeof WS_METHODS.claudeRcWatch
  | typeof WS_METHODS.terminalHandoffStatus
  | typeof WS_METHODS.subagentRankingsSubscribe
  | typeof WS_METHODS.teamBoardSubscribe
  | typeof WS_METHODS.harnessDefaultsSubscribe
  | typeof WS_METHODS.outsideAgentsSubscribe
  | typeof WS_METHODS.workflowsSubscribe
  | typeof WS_METHODS.draftsSubscribe
  | typeof WS_METHODS.notesSubscribe
  | typeof WS_METHODS.workflowsSubscribe
  | typeof WS_METHODS.botsSubscribe
  | typeof WS_METHODS.sideChatSubscribe
  | typeof WS_METHODS.codexAuthCallbackSubscribe
  | typeof WS_METHODS.providerAuthSubscribe
  | typeof WS_METHODS.providerInstallSubscribe
  | typeof ORCHESTRATION_V2_WS_METHODS.subscribeShell
  | typeof ORCHESTRATION_V2_WS_METHODS.subscribeThread
  | typeof ORCHESTRATION_V2_WS_METHODS.subscribeMonitors
  | typeof ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput
  | typeof ORCHESTRATION_V2_WS_METHODS.searchThreadStream
  | typeof ORCHESTRATION_V2_WS_METHODS.searchThreadsStream
  | typeof WS_METHODS.subscribeAuthAccess
  | typeof WS_METHODS.subscribeServerConfig
  | typeof WS_METHODS.subscribeServerLifecycle
  | typeof WS_METHODS.scheduledTasksSubscribe
  | typeof WS_METHODS.serverGetStorageCleanupReport
  | typeof WS_METHODS.subscribeTerminalEvents
  | typeof WS_METHODS.subscribeTerminalMetadata
  | typeof WS_METHODS.subscribePreviewEvents
  | typeof WS_METHODS.subscribeDiscoveredLocalServers
  | typeof WS_METHODS.subscribeComputerUse
  | typeof WS_METHODS.subscribeDeviceState
  | typeof WS_METHODS.subscribeResourceTelemetry
  | typeof WS_METHODS.subscribeBusyChats
  | typeof WS_METHODS.pullRequestsSubscribeRefreshes
  | typeof WS_METHODS.subscribeVcsStatus
  | typeof WS_METHODS.subscribeWorktreeSetup
  | typeof WS_METHODS.subscribeProjectClones
  | typeof WS_METHODS.terminalAttach
  | typeof WS_METHODS.terminalObserve;

export type EnvironmentStreamCommandRpcTag =
  | typeof WS_METHODS.chatGptHandoffSubscribe
  | typeof WS_METHODS.cloudInstallRelayClient
  | typeof WS_METHODS.serverUpdateServerWithProgress
  | typeof WS_METHODS.gitRunStackedAction;

export type EnvironmentStreamRpcTag =
  | EnvironmentSubscriptionRpcTag
  | EnvironmentStreamCommandRpcTag;

export type EnvironmentUnaryRpcTag = Exclude<EnvironmentRpcTag, EnvironmentStreamRpcTag>;

export interface EnvironmentRpcSubscriptionObservation {
  readonly environmentId: string;
  readonly method: EnvironmentSubscriptionRpcTag;
  readonly input: unknown;
}

export class EnvironmentRpcSubscriptionObserver extends Context.Reference<{
  readonly observe: (
    subscription: EnvironmentRpcSubscriptionObservation,
  ) => Effect.Effect<Effect.Effect<void>>;
}>("@t3tools/client-runtime/rpc/EnvironmentRpcSubscriptionObserver", {
  defaultValue: () => ({
    observe: () => Effect.succeed(Effect.void),
  }),
}) {}

export const isRpcClientError = Schema.is(RpcClientError.RpcClientError);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);

/** Ceiling for the doubling delay between same-session expected-failure retries. */
const MAX_EXPECTED_FAILURE_RETRY_DELAY_MS = 30_000;

/** Doubles `base` for each consecutive retry, capped at 30 seconds. */
export const subscriptionRetryDelay = (base: Duration.Input, retries: number) =>
  Duration.millis(
    Math.min(Duration.toMillis(base) * 2 ** retries, MAX_EXPECTED_FAILURE_RETRY_DELAY_MS),
  );

/**
 * A foreground signal this soon after a subscription (re)started has nothing
 * to catch up on: the server streams everything from the moment it subscribed.
 * iOS reports the app active a beat after a cold launch has already connected,
 * and restarting then would cut off the snapshot it is still applying.
 */
const RESUBSCRIBE_SETTLE_MS = 3_000;

export type EnvironmentRpcInput<TTag extends EnvironmentRpcTag> = Parameters<RpcMethod<TTag>>[0];

export type EnvironmentRpcSuccess<TTag extends EnvironmentUnaryRpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Effect.Effect<infer A, any, any>
    ? A
    : never;

export type EnvironmentRpcFailure<TTag extends EnvironmentUnaryRpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Effect.Effect<any, infer E, any>
    ? E
    : never;

export type EnvironmentRpcStreamValue<TTag extends EnvironmentStreamRpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Stream.Stream<infer A, any, any>
    ? A
    : never;

export type EnvironmentRpcStreamFailure<TTag extends EnvironmentStreamRpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Stream.Stream<any, infer E, any>
    ? E
    : never;

const currentSession = Effect.fn("EnvironmentRpc.currentSession")(function* () {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  return yield* SubscriptionRef.get(supervisor.session).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.fail(
            new EnvironmentRpcUnavailableError({
              environmentId: supervisor.target.environmentId,
              message: `${supervisor.target.label} is not connected.`,
              notSent: true,
            }),
          ),
        onSome: Effect.succeed,
      }),
    ),
  );
});

export const getInitialServerConfig = Effect.fn("EnvironmentRpc.getInitialServerConfig")(
  function* () {
    const session = yield* currentSession();
    return yield* session.initialConfig;
  },
);

/** A missing session guard denies protected reads and writes. */
export class RpcPermissionGuard extends Context.Reference<{
  readonly authorize: (
    environmentId: EnvironmentId,
    method: string,
    input: unknown,
  ) => Effect.Effect<void, EnvironmentAuthorizationError>;
}>("@t3tools/client-runtime/rpc/RpcPermissionGuard", {
  defaultValue: () => ({
    authorize: (_environmentId, method, input) => {
      const scope = clientRpcRequiredScopes(method, input)[0];
      return scope === undefined
        ? Effect.void
        : Effect.fail(
            new EnvironmentAuthorizationError({
              ...authScopeRequiredResponse(scope),
              message: `This connection requires ${scope}.`,
            }),
          );
    },
  }),
}) {}

const authorizeRequest = Effect.fn("EnvironmentRpc.authorize")(function* (
  method: string,
  input: unknown,
) {
  if (clientRpcRequiredScopes(method, input).length === 0) return;
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const guard = yield* RpcPermissionGuard;
  yield* guard.authorize(supervisor.target.environmentId, method, input);
});

export const requestGuarded = Effect.fn("EnvironmentRpc.request")(function* <
  TTag extends EnvironmentUnaryRpcTag,
>(tag: TTag, input: EnvironmentRpcInput<TTag>) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  yield* Effect.annotateCurrentSpan({
    "environment.id": supervisor.target.environmentId,
    "rpc.method": tag,
  });
  const session = yield* currentSession();
  yield* authorizeRequest(tag, input);
  const check = legacyEditChecks[tag];
  const observer = yield* EnvironmentRpcRequestObserver;
  const method = session.client[tag] as (
    input: EnvironmentRpcInput<TTag>,
  ) => Effect.Effect<EnvironmentRpcSuccess<TTag>, EnvironmentRpcFailure<TTag>>;
  const completeObservation = yield* observer.observe({
    environmentId: supervisor.target.environmentId,
    method: tag,
  });
  const timings = yield* ConnectionTimings;
  const replayable =
    tag === ORCHESTRATION_V2_WS_METHODS.dispatchCommand ||
    tag === WS_METHODS.sideChatOpen ||
    tag === WS_METHODS.sideChatSend;
  const operation = check
    ? check(session, input).pipe(
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(
              new EnvironmentRpcUnavailableError({
                environmentId: supervisor.target.environmentId,
                message: `${supervisor.target.label} did not answer in time.`,
                notSent: true,
              }),
            ),
        }),
        Effect.andThen(() => method(input)),
      )
    : method(input);
  return yield* (
    replayable && timings.commandAckTimeout !== undefined
      ? operation.pipe(
          Effect.timeoutOrElse({
            duration:
              session.responseTimeoutMs === undefined
                ? timings.commandAckTimeout
                : yield* session.responseTimeoutMs(
                    Duration.toMillis(Duration.fromInputUnsafe(timings.commandAckTimeout)),
                  ),
            orElse: () =>
              supervisor.retryNow.pipe(
                Effect.andThen(
                  Effect.fail(
                    new EnvironmentRpcUnavailableError({
                      environmentId: supervisor.target.environmentId,
                      message: `${supervisor.target.label} did not answer in time.`,
                    }),
                  ),
                ),
              ),
          }),
        )
      : operation
  ).pipe(Effect.ensuring(completeObservation));
});

export function runStreamGuarded<TTag extends EnvironmentStreamCommandRpcTag>(
  tag: TTag,
  input: EnvironmentRpcInput<TTag>,
): Stream.Stream<
  EnvironmentRpcStreamValue<TTag>,
  | EnvironmentRpcStreamFailure<TTag>
  | EnvironmentRpcUnavailableError
  | EnvironmentAuthorizationError,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  return Stream.unwrap(
    authorizeRequest(tag, input).pipe(
      Effect.andThen(currentSession()),
      Effect.map((session) => {
        const method = session.client[tag] as (
          input: EnvironmentRpcInput<TTag>,
        ) => Stream.Stream<EnvironmentRpcStreamValue<TTag>, EnvironmentRpcStreamFailure<TTag>>;
        return method(input);
      }),
    ),
  ).pipe(
    Stream.withSpan("EnvironmentRpc.runStream", {
      attributes: { "rpc.method": tag },
    }),
  );
}

/**
 * Only a newer server checks the tree Git actually stages. On older ones check the list
 * again just before sending. Turning a whole commit into an explicit file selection would
 * add a local copy back after git rm --cached and stop Git finishing a merge.
 */
const checkReviewedPaths = Effect.fnUntraced(function* (
  session: RpcSession,
  input: EnvironmentRpcInput<"git.runStackedAction">,
) {
  if (!input.reviewedPaths || input.filePaths || input.resume) return;
  const capabilities = yield* session.initialConfig.pipe(
    Effect.map((config) => config.environment.capabilities),
    Effect.orElseSucceed(() => undefined),
  );
  if (capabilities?.gitReviewedPaths) return;
  const refused = (detail: string) =>
    new GitCommandError({ operation: "review", command: "git commit", cwd: input.cwd, detail });
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const observer = yield* EnvironmentRpcRequestObserver;
  const finish = yield* observer.observe({
    environmentId: supervisor.target.environmentId,
    method: WS_METHODS.vcsRefreshStatus,
  });
  const status = yield* session.client[WS_METHODS.vcsRefreshStatus]({ cwd: input.cwd }).pipe(
    Effect.ensuring(finish),
  );
  const reviewed = new Set(input.reviewedPaths);
  if (status.workingTree.files.some((file) => !reviewed.has(file.path)))
    return yield* refused(
      "More files changed before Git started. Nothing was committed. Review the changes and try again.",
    );
  if (
    !status.workingTree.files.length &&
    status.unfinishedWork?.kind === "merge" &&
    !capabilities?.gitEmptyMerge
  )
    return yield* refused("Update SSHCode on this computer to finish a merge with no changes.");
});

/** How long a dropped git action waits for the connection to come back. */
const GIT_ACTION_RESUME_WAIT = "10 minutes";
/** A closing connection fails its calls just before it reports itself closed. */
const CLOSED_SESSION_SETTLE = "1 second";

/**
 * Runs a git action and, when the connection drops while it runs, follows it again on the next
 * one: the server finishes it either way. A server without `gitActionResume` stops the action
 * with its client, so there the drop is reported as it is.
 */
export function runGitActionGuarded(input: EnvironmentRpcInput<"git.runStackedAction">) {
  type Failure =
    | EnvironmentRpcStreamFailure<"git.runStackedAction">
    | EnvironmentRpcUnavailableError
    | EnvironmentAuthorizationError;
  type ActionStream = Stream.Stream<
    EnvironmentRpcStreamValue<"git.runStackedAction">,
    Failure,
    EnvironmentSupervisor.EnvironmentSupervisor
  >;
  const nextSession = Effect.fnUntraced(function* (
    lost: RpcSession,
    cause: Cause.Cause<Failure>,
    phase: "review" | "action",
  ): Effect.fn.Return<RpcSession, Failure, EnvironmentSupervisor.EnvironmentSupervisor> {
    const mayBeDropped =
      Cause.hasInterruptsOnly(cause) ||
      cause.reasons.some((reason) => Cause.isFailReason(reason) && isRpcClientError(reason.error));
    // An action can also end this way on a live connection, where no other one is coming.
    const dropped =
      mayBeDropped &&
      Option.isSome(
        yield* lost.closed.pipe(Effect.ignore, Effect.timeoutOption(CLOSED_SESSION_SETTLE)),
      );
    if (!dropped) return yield* Effect.failCause(cause);
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const next = yield* SubscriptionRef.changes(supervisor.session).pipe(
      Stream.filter((session) => Option.isSome(session) && session.value !== lost),
      Stream.runHead,
      Effect.map(Option.flatten),
      Effect.timeoutOption(GIT_ACTION_RESUME_WAIT),
      Effect.map(Option.flatten),
    );
    if (Option.isNone(next)) return yield* Effect.failCause(cause);
    // A dropped review has sent nothing. Even older computers can start from the review again.
    if (phase === "review") return next.value;
    const resumes = yield* next.value.initialConfig.pipe(
      Effect.map((config) => config.environment.capabilities.gitActionResume === true),
      Effect.orElseSucceed(() => false),
    );
    return resumes ? next.value : yield* Effect.failCause(cause);
  });
  const follow = (session: RpcSession, resume: boolean): ActionStream =>
    session.client[WS_METHODS.gitRunStackedAction](
      resume ? { ...input, resume: true } : input,
    ).pipe(
      Stream.catchCause((cause) =>
        Stream.unwrap(
          nextSession(session, cause, "action").pipe(Effect.map((next) => follow(next, true))),
        ),
      ),
    );
  const start = (session: RpcSession): ActionStream =>
    Stream.unwrap(
      checkReviewedPaths(session, input).pipe(
        Effect.map(() => follow(session, false)),
        Effect.catchCause((cause) => nextSession(session, cause, "review").pipe(Effect.map(start))),
      ),
    );
  return Stream.unwrap(
    authorizeRequest(WS_METHODS.gitRunStackedAction, input).pipe(
      Effect.andThen(currentSession()),
      Effect.map(start),
    ),
  ).pipe(
    Stream.withSpan("EnvironmentRpc.runStream", {
      attributes: { "rpc.method": WS_METHODS.gitRunStackedAction },
    }),
  );
}

interface SubscriptionOptions<TTag extends EnvironmentSubscriptionRpcTag> {
  /** Reports protocol or programming defects without changing their recovery policy. */
  readonly onDefect?: (
    cause: Cause.Cause<EnvironmentRpcStreamFailure<TTag>>,
  ) => Effect.Effect<void, never, never>;
  readonly onExpectedFailure?: (
    cause: Cause.Cause<EnvironmentRpcStreamFailure<TTag>>,
  ) => Effect.Effect<void, never, never>;
  /**
   * First delay before resubscribing on the same session after an expected
   * failure. Each consecutive failure doubles it up to 30 seconds, and the
   * first value from a healthy stream resets it. Authorization failures are
   * not retried; they wait for the next session or `resubscribe` signal.
   */
  readonly retryExpectedFailureAfter?: Duration.Input;
  readonly resubscribe?: Stream.Stream<unknown, never, never>;
  /** Called after subscription setup, immediately before starting the stream. */
  readonly onSubscribe?: () => void;
  /** Start subscribing while the socket is synchronizing initial config, before `session` publishes. */
  readonly includeOpeningSession?: boolean;
  /**
   * With `includeOpeningSession`, holds what an opening session sends until `session`
   * publishes it. For a caller that does not check the session's config itself.
   */
  readonly holdUntilPublished?: boolean;
}

/**
 * Lets nothing from an opening session through before the supervisor publishes
 * it, so a session that fails validation never reaches cached state.
 *
 * Keeps draining upstream while waiting for publication: Effect's RPC socket
 * reader delivers chunks into each stream's bounded queue on its single read
 * loop, so stalling an opening subscription before `subscribeServerConfig`
 * arrives deadlocks the entire socket (including config snapshot and pongs).
 */
function startHeldStream<A, E>(
  published: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession>>,
  session: RpcSession,
  stream: Stream.Stream<A, E>,
): Effect.Effect<Stream.Stream<A, E>, never, Scope.Scope> {
  return Effect.gen(function* () {
    const current = yield* SubscriptionRef.get(published);
    if (Option.isSome(current) && current.value === session) {
      return stream;
    }

    const pull = yield* Stream.toPull(stream);
    const buffered: Array<Arr.NonEmptyReadonlyArray<A>> = [];
    let bufferedIndex = 0;
    let terminal: Cause.Cause<E | Cause.Done> | undefined;
    let drainerDone = false;
    const released = yield* Deferred.make<void>();

    yield* SubscriptionRef.changes(published).pipe(
      Stream.filter((next) => Option.isSome(next) && next.value === session),
      Stream.runHead,
      Effect.andThen(Deferred.succeed(released, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    );

    const drainer = yield* Effect.gen(function* () {
      while (!Deferred.isDoneUnsafe(released)) {
        const exit = yield* Effect.exit(pull);
        if (Exit.isSuccess(exit)) {
          buffered.push(exit.value);
        } else {
          terminal = exit.cause;
          return;
        }
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          drainerDone = true;
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );

    const takeBuffered = (): Arr.NonEmptyReadonlyArray<A> | undefined => {
      if (bufferedIndex >= buffered.length) return undefined;
      const next = buffered[bufferedIndex]!;
      bufferedIndex += 1;
      if (bufferedIndex === buffered.length) {
        buffered.length = 0;
        bufferedIndex = 0;
      }
      return next;
    };

    return Stream.fromPull(
      Effect.succeed(
        Effect.gen(function* () {
          if (!Deferred.isDoneUnsafe(released)) {
            yield* Deferred.await(released);
          }
          const next = takeBuffered();
          if (next !== undefined) {
            return next;
          }
          if (!drainerDone) {
            yield* Fiber.join(drainer);
            const drained = takeBuffered();
            if (drained !== undefined) {
              return drained;
            }
          }
          if (terminal !== undefined) {
            return yield* Effect.failCause(terminal);
          }
          return yield* pull;
        }),
      ),
    );
  });
}

function holdUntilPublished<A, E>(
  published: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession>>,
  session: RpcSession,
  stream: Stream.Stream<A, E>,
): Stream.Stream<A, E> {
  return Stream.unwrap(startHeldStream(published, session, stream));
}

export function subscribeDynamicMapped<TTag extends EnvironmentSubscriptionRpcTag, A>(
  tag: TTag,
  makeInput: (session: RpcSession) => Effect.Effect<EnvironmentRpcInput<TTag>, never, Scope.Scope>,
  mapStream: (
    session: RpcSession,
    stream: Stream.Stream<EnvironmentRpcStreamValue<TTag>, EnvironmentRpcStreamFailure<TTag>>,
  ) => Stream.Stream<A, EnvironmentRpcStreamFailure<TTag>>,
  options?: SubscriptionOptions<TTag>,
): Stream.Stream<
  A,
  EnvironmentRpcStreamFailure<TTag>,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  return Stream.unwrap(
    Effect.gen(function* () {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const observer = yield* EnvironmentRpcSubscriptionObserver;
      const parentScope = yield* Scope.Scope;
      const openingSession =
        options?.includeOpeningSession === true ? supervisor.openingSession : undefined;
      const methodFor = (session: RpcSession) =>
        (tag === WS_METHODS.subscribeServerConfig
          ? session.subscribeServerConfig
          : session.client[tag]) as (
          input: EnvironmentRpcInput<TTag>,
        ) => Stream.Stream<EnvironmentRpcStreamValue<TTag>, EnvironmentRpcStreamFailure<TTag>>;

      // When a speculative replacement opens while a live session is still active,
      // prewarm the subscription on `openingSession` behind `startHeldStream` so
      // adoption gets the already-buffered snapshot/delta with zero extra RTT while
      // leaving the active session undisturbed if its probe wins. Each candidate
      // starts in its own forked fiber so a stuck `makeInput` (e.g. a closed session
      // whose `initialConfig` never settles) never wedges the prewarm loop.
      let prewarmed:
        | {
            readonly session: RpcSession;
            readonly starter: Fiber.Fiber<
              Option.Option<Stream.Stream<A, EnvironmentRpcStreamFailure<TTag>>>
            >;
            readonly scope: Scope.Closeable;
          }
        | undefined;
      const discardPrewarmed = Effect.suspend(() => {
        const current = prewarmed;
        prewarmed = undefined;
        return current === undefined
          ? Effect.void
          : Fiber.interrupt(current.starter).pipe(
              Effect.andThen(Scope.close(current.scope, Exit.void)),
            );
      });
      if (openingSession !== undefined && options?.holdUntilPublished === true) {
        yield* Effect.addFinalizer(() => discardPrewarmed);
        yield* SubscriptionRef.changes(openingSession).pipe(
          Stream.changesWith(
            (previous, next) => Option.getOrNull(previous) === Option.getOrNull(next),
          ),
          Stream.runForEach((opening) =>
            Effect.gen(function* () {
              const candidate = Option.getOrUndefined(opening);
              const active = Option.getOrUndefined(yield* SubscriptionRef.get(supervisor.session));
              if (candidate === undefined || active === undefined || candidate === active) {
                if (prewarmed !== undefined && prewarmed.session !== active) {
                  yield* discardPrewarmed;
                }
                return;
              }
              if (prewarmed?.session === candidate) return;
              yield* discardPrewarmed;
              const scope = yield* Scope.fork(parentScope);
              const starter = yield* Effect.gen(function* () {
                const input = yield* makeInput(candidate);
                const completeObservation = yield* observer.observe({
                  environmentId: supervisor.target.environmentId,
                  method: tag,
                  input,
                });
                yield* Effect.addFinalizer(() => completeObservation);
                if (options?.onSubscribe) yield* Effect.sync(options.onSubscribe);
                const sent = Stream.suspend(() => methodFor(candidate)(input));
                const held = yield* startHeldStream(supervisor.session, candidate, sent);
                return mapStream(candidate, held);
              }).pipe(
                Scope.provide(scope),
                Effect.exit,
                Effect.flatMap((exit) =>
                  Exit.isSuccess(exit)
                    ? Effect.succeed(Option.some(exit.value))
                    : Scope.close(scope, exit).pipe(Effect.as(Option.none())),
                ),
                Effect.forkIn(parentScope, { startImmediately: true }),
              );
              prewarmed = { session: candidate, starter, scope };
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
      }

      const readSession = () =>
        openingSession === undefined
          ? SubscriptionRef.get(supervisor.session)
          : SubscriptionRef.get(supervisor.session).pipe(
              Effect.filterOrElse(Option.isSome, () => SubscriptionRef.get(openingSession)),
            );
      const sessionChanges =
        openingSession === undefined
          ? SubscriptionRef.changes(supervisor.session)
          : Stream.merge(
              SubscriptionRef.changes(supervisor.session),
              SubscriptionRef.changes(openingSession),
            ).pipe(
              Stream.mapEffect(readSession),
              Stream.changesWith(
                (previous, next) => Option.getOrNull(previous) === Option.getOrNull(next),
              ),
            );
      let lastSubscribedAtMs = Number.NEGATIVE_INFINITY;
      const sessions =
        options?.resubscribe === undefined
          ? sessionChanges
          : Stream.merge(
              sessionChanges,
              options.resubscribe.pipe(
                Stream.filterEffect(() =>
                  Clock.currentTimeMillis.pipe(
                    Effect.map((now) => now - lastSubscribedAtMs >= RESUBSCRIBE_SETTLE_MS),
                  ),
                ),
                Stream.mapEffect(readSession),
              ),
            );
      return sessions.pipe(
        Stream.switchMap(
          Option.match({
            onNone: () => Stream.empty,
            onSome: (session) => {
              const method = methodFor(session);
              // Consecutive expected-failure retries on this session. Reset by
              // the first value a resubscribed stream delivers.
              let expectedFailureRetries = 0;
              const subscribeToSession = (): Stream.Stream<A, EnvironmentRpcStreamFailure<TTag>> =>
                Stream.suspend(() =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      lastSubscribedAtMs = yield* Clock.currentTimeMillis;
                      if (prewarmed?.session === session) {
                        const claimed = prewarmed;
                        prewarmed = undefined;
                        // A switch away mid-start must not leave the candidate's session open.
                        const started = yield* Fiber.join(claimed.starter).pipe(
                          Effect.onInterrupt(() =>
                            Fiber.interrupt(claimed.starter).pipe(
                              Effect.andThen(Scope.close(claimed.scope, Exit.void)),
                            ),
                          ),
                        );
                        if (Option.isSome(started)) {
                          return started.value.pipe(
                            Stream.onFirst(() =>
                              Effect.sync(() => {
                                expectedFailureRetries = 0;
                              }),
                            ),
                            Stream.ensuring(Scope.close(claimed.scope, Exit.void)),
                          );
                        }
                      }
                      const input = yield* makeInput(session);
                      const completeObservation = yield* observer.observe({
                        environmentId: supervisor.target.environmentId,
                        method: tag,
                        input,
                      });
                      if (options?.onSubscribe) yield* Effect.sync(options.onSubscribe);
                      const sent = Stream.suspend(() => method(input));
                      const stream = mapStream(
                        session,
                        options?.holdUntilPublished === true
                          ? holdUntilPublished(supervisor.session, session, sent)
                          : sent,
                      ).pipe(
                        Stream.onFirst(() =>
                          Effect.sync(() => {
                            expectedFailureRetries = 0;
                          }),
                        ),
                      );
                      return stream.pipe(Stream.ensuring(completeObservation));
                    }),
                  ).pipe(
                    Stream.tapCause((cause) =>
                      options?.onDefect !== undefined &&
                      cause.reasons.some(
                        (reason) =>
                          reason._tag === "Die" ||
                          (reason._tag === "Fail" &&
                            isRpcClientError(reason.error) &&
                            reason.error.reason._tag === "RpcClientDefect"),
                      )
                        ? options.onDefect(cause)
                        : Effect.void,
                    ),
                    Stream.catchCause((cause) => {
                      const retryAfter = (base: Duration.Input) => {
                        const delay = subscriptionRetryDelay(base, expectedFailureRetries);
                        expectedFailureRetries += 1;
                        return Stream.fromEffect(Effect.sleep(delay)).pipe(
                          Stream.drain,
                          Stream.concat(subscribeToSession()),
                        );
                      };
                      // Whoever reads this stream was not interrupted, or this would not run: the
                      // server or a closing connection cut it off. Passed on, it would end the
                      // subscription for good, also for every later session.
                      if (cause.reasons.length > 0 && Cause.hasInterruptsOnly(cause)) {
                        return retryAfter("250 millis");
                      }
                      const hasOnlyExpectedFailures =
                        cause.reasons.length > 0 &&
                        cause.reasons.every((reason) => reason._tag === "Fail");
                      const isTransportFailure =
                        hasOnlyExpectedFailures &&
                        cause.reasons.every(
                          (reason) => reason._tag === "Fail" && isRpcClientError(reason.error),
                        );
                      if (isTransportFailure) {
                        return Stream.fromEffect(
                          Effect.logWarning(
                            "Durable RPC subscription lost its transport; waiting for the next session.",
                            {
                              cause: Cause.pretty(cause),
                              method: tag,
                              environmentId: supervisor.target.environmentId,
                            },
                          ),
                        ).pipe(Stream.drain);
                      }
                      if (hasOnlyExpectedFailures && options?.onExpectedFailure !== undefined) {
                        const handled = Stream.fromEffect(options.onExpectedFailure(cause)).pipe(
                          Stream.drain,
                        );
                        const isAuthorizationFailure = cause.reasons.some(
                          (reason) =>
                            reason._tag === "Fail" && isEnvironmentAuthorizationError(reason.error),
                        );
                        if (
                          options.retryExpectedFailureAfter === undefined ||
                          isAuthorizationFailure
                        ) {
                          return handled;
                        }
                        return handled.pipe(
                          Stream.concat(retryAfter(options.retryExpectedFailureAfter)),
                        );
                      }
                      return Stream.failCause(cause);
                    }),
                  ),
                );
              return subscribeToSession();
            },
          }),
        ),
      );
    }),
  ).pipe(
    Stream.withSpan("EnvironmentRpc.subscribe", {
      attributes: { "rpc.method": tag },
    }),
  );
}

export function subscribeDynamic<TTag extends EnvironmentSubscriptionRpcTag>(
  tag: TTag,
  makeInput: (session: RpcSession) => Effect.Effect<EnvironmentRpcInput<TTag>, never, Scope.Scope>,
  options?: SubscriptionOptions<TTag>,
): Stream.Stream<
  EnvironmentRpcStreamValue<TTag>,
  EnvironmentRpcStreamFailure<TTag>,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  return subscribeDynamicMapped(tag, makeInput, (_session, stream) => stream, options);
}

/** Tags each value before `switchMap` can buffer it across a session change. */
export function subscribeDynamicWithSession<TTag extends EnvironmentSubscriptionRpcTag>(
  tag: TTag,
  makeInput: (session: RpcSession) => Effect.Effect<EnvironmentRpcInput<TTag>, never, Scope.Scope>,
  options?: SubscriptionOptions<TTag>,
): Stream.Stream<
  readonly [session: RpcSession, value: EnvironmentRpcStreamValue<TTag>],
  EnvironmentRpcStreamFailure<TTag>,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  return subscribeDynamicMapped(
    tag,
    makeInput,
    (session, stream) => stream.pipe(Stream.map((value) => [session, value] as const)),
    options,
  );
}

export function subscribe<TTag extends EnvironmentSubscriptionRpcTag>(
  tag: TTag,
  input: EnvironmentRpcInput<TTag>,
  options?: SubscriptionOptions<TTag>,
): Stream.Stream<
  EnvironmentRpcStreamValue<TTag>,
  EnvironmentRpcStreamFailure<TTag>,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  return subscribeDynamic(tag, () => Effect.succeed(input), options);
}

const extensionClients = new WeakMap<RpcSession, WeakMap<object, unknown>>();

/**
 * A call on an optional RPC group that an installed server extension merged into the
 * socket. One client per group rides each session's own protocol and ends with it.
 * The server authorizes every call; a server without the extension fails the call.
 */
export const requestExtension = Effect.fn("EnvironmentRpc.requestExtension")(function* <
  Rpcs extends Rpc.Any,
  A,
  E,
>(
  group: RpcGroup.RpcGroup<Rpcs>,
  call: (client: RpcClient.RpcClient<Rpcs, RpcClientError.RpcClientError>) => Effect.Effect<A, E>,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const session = yield* currentSession();
  const protocol = session.protocol;
  if (protocol === undefined) {
    return yield* new EnvironmentRpcUnavailableError({
      environmentId: supervisor.target.environmentId,
      message: `${supervisor.target.label} cannot run this here.`,
    });
  }
  const clients = extensionClients.get(session) ?? new WeakMap<object, unknown>();
  extensionClients.set(session, clients);
  let client = clients.get(group) as
    | RpcClient.RpcClient<Rpcs, RpcClientError.RpcClientError>
    | undefined;
  if (client === undefined) {
    const scope = yield* Scope.make();
    client = (yield* RpcClient.make(group).pipe(
      Scope.provide(scope),
      Effect.provide(protocol),
    )) as RpcClient.RpcClient<Rpcs, RpcClientError.RpcClientError>;
    clients.set(group, client);
    yield* Effect.forkDetach(
      session.closed.pipe(Effect.exit, Effect.andThen(Scope.close(scope, Exit.void))),
    );
  }
  return yield* call(client);
});

/** Protected calls must supply the session guard at dispatch. */
export const request = <TTag extends Exclude<EnvironmentUnaryRpcTag, ClientGuardedRpcTag>>(
  tag: TTag,
  input: EnvironmentRpcInput<TTag>,
) => requestGuarded(tag, input);

export const runStream = <
  TTag extends Exclude<EnvironmentStreamCommandRpcTag, ClientGuardedRpcTag>,
>(
  tag: TTag,
  input: EnvironmentRpcInput<TTag>,
) => runStreamGuarded(tag, input);
