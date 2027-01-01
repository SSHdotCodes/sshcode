import {
  agentBehaviorLevels,
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerLifecycleLegacyThreadMigrationPayload,
  type ServerLifecycleWelcomePayload,
  type ServerLifecycleStreamReadyEvent,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateResult,
  type SideChatState,
  type SideChatStreamValue,
  type SideChatTextAppend,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
  createRuntimeCommand,
  failWhenConnectionDrops,
  provideRpcPermissions,
  scheduleAtomCommandEffect,
} from "./runtime.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { publishSharedSkillsCatalog } from "../providerSkills.ts";
import { failureMessage } from "../errors/plainFailure.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";
import { savedDigest } from "../platform/savedDigest.ts";
import { runCachePersistence } from "./cachePersistence.ts";
import { sameData } from "./sameData.ts";
import {
  isRpcClientError,
  request,
  requestGuarded,
  runStream,
  subscribe,
  subscribeDynamicWithSession,
  type EnvironmentRpcInput,
} from "../rpc/client.ts";
import { sendWithSocketRecovery, withSendTimeout } from "../rpc/pendingSend.ts";
import type { RpcSession } from "../rpc/session.ts";
import { followStreamInEnvironment } from "./runtime.ts";
import {
  applyServerConfigProjection,
  type ServerConfigProjection,
  withoutEnvironmentThemes,
} from "./serverConfigProjection.ts";

// Exported server state includes this type in its inferred public return type.
export type { ServerConfigProjection } from "./serverConfigProjection.ts";

/** Cancel a settings check with its page. The signal stays on the client. */
const whileOpen = <A, E, R>(request: Effect.Effect<A, E, R>, signal: AbortSignal) => {
  if (signal.aborted) return Effect.interrupt;
  return Effect.raceFirst(
    request,
    Effect.callback<never>((resume) => {
      const stop = () => resume(Effect.interrupt);
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
      return Effect.sync(() => signal.removeEventListener("abort", stop));
    }),
  );
};

class SideChatPatchGap extends Schema.TaggedError<SideChatPatchGap>()("SideChatPatchGap", {}) {}

function applySideChatTextAppend(state: SideChatState | null, patch: SideChatTextAppend) {
  if (state === null || state.sideChatId !== patch.sideChatId) return undefined;
  const index = state.messages.findIndex((message) => message.id === patch.messageId);
  const message = state.messages[index];
  if (message?.role !== "assistant" || message.text.length !== patch.previousLength)
    return undefined;
  const messages = [...state.messages];
  messages[index] = { ...message, text: message.text + patch.text };
  return { ...state, messages };
}

/** A bad base restarts the subscription, whose first frame is always a snapshot. */
export function decodeSideChatStream<E, R>(
  stream: Stream.Stream<SideChatStreamValue, E, R>,
): Stream.Stream<SideChatState | null, E, R> {
  return Stream.suspend(() => {
    let state: SideChatState | null = null;
    return stream.pipe(
      Stream.mapEffect((value) => {
        if (value?.kind !== "text-append") {
          state = value;
          return Effect.succeed(state);
        }
        const next = applySideChatTextAppend(state, value);
        if (next === undefined) return Effect.fail(new SideChatPatchGap());
        state = next;
        return Effect.succeed(state);
      }),
      Stream.catchTag("SideChatPatchGap", () => decodeSideChatStream(stream)),
    );
  });
}

export type ServerUpdateStage = "downloading" | "installing" | "resuming";

export type ServerUpdateState =
  | { readonly status: "idle" }
  | {
      readonly status: "running";
      readonly stage: ServerUpdateStage;
      readonly fromVersion: string;
      readonly targetVersion: string;
    }
  | {
      readonly status: "failed";
      readonly stage: ServerUpdateStage;
      readonly fromVersion: string;
      readonly targetVersion: string;
      readonly message: string;
    };

export interface ServerUpdateTarget {
  readonly environmentId: EnvironmentId;
  readonly input: EnvironmentRpcInput<typeof WS_METHODS.serverUpdateServer>;
}

const IDLE_SERVER_UPDATE_STATE: ServerUpdateState = { status: "idle" };
const EMPTY_SERVER_UPDATE_STATE_ATOM = Atom.make<ServerUpdateState>(IDLE_SERVER_UPDATE_STATE).pipe(
  Atom.withLabel("environment-data:server:update-state:empty"),
);
/** Shared with the outdated-host update, which reports through the same state. */
export const serverUpdateStateAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<ServerUpdateState>(IDLE_SERVER_UPDATE_STATE).pipe(
    Atom.withLabel(`environment-data:server:update-state:${environmentId}`),
  ),
);

export class ServerUpdateResumeTimeoutError extends Schema.TaggedError<ServerUpdateResumeTimeoutError>()(
  "ServerUpdateResumeTimeoutError",
  {
    environmentId: Schema.String,
    targetVersion: Schema.String,
  },
) {
  override get message(): string {
    return `The computer did not come back with version ${this.targetVersion}. Check that it is on and online.`;
  }
}

export class ServerUpdateProgressIncompleteError extends Schema.TaggedError<ServerUpdateProgressIncompleteError>()(
  "ServerUpdateProgressIncompleteError",
  {
    targetVersion: Schema.String,
  },
) {
  override get message(): string {
    return `The computer did not restart into ${this.targetVersion}. Update again.`;
  }
}

/** The service launcher's codes for an update it took back, in words. */
const UPDATE_END_REASONS: Readonly<Record<string, string>> = {
  "candidate-exited": "the new version stopped while starting",
  "candidate-start-failed": "the new version could not start",
  "db-backup-failed": "its data could not be backed up first",
  "prepared-timeout": "the new version took too long to start",
  "state-dir-owned": "another SSHCode there uses the same data",
  "target-runtime-missing": "the download was missing",
};

export class ServerUpdateTerminalError extends Schema.TaggedError<ServerUpdateTerminalError>()(
  "ServerUpdateTerminalError",
  {
    targetVersion: Schema.String,
    status: Schema.Literals(["committed", "rolled-back", "failed"]),
    reason: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const failed = `The update to ${this.targetVersion} did not work`;
    if (this.reason === undefined) return `${failed}.`;
    const why = UPDATE_END_REASONS[this.reason.split(":")[0]!];
    return `${failed}${why === undefined ? "" : `: ${why}`}. The computer is back on the version before.`;
  }
}

const isNotRegistered = Schema.is(EnvironmentRegistry.EnvironmentNotRegisteredError);

// Covers the service launcher's 30-minute trial deadline (PREPARED_TIMEOUT_MS)
// and a final restart of the previous version when the trial rolls back.
const SERVER_UPDATE_RESUME_TIMEOUT = Duration.minutes(32);

export function matchesServerUpdateReadyEvent(
  result: ServerSelfUpdateResult,
  event: ServerLifecycleStreamReadyEvent,
): boolean {
  return result.updateId === undefined
    ? event.payload.environment.serverVersion === result.targetVersion
    : event.payload.updateOutcome?.id === result.updateId;
}

export function matchesServerUpdateResumeEvent(
  result: ServerSelfUpdateResult,
  event: ServerLifecycleStreamReadyEvent,
): boolean {
  return (
    (result.method === "desktop-app" && result.desktopUpdateToken !== undefined) ||
    matchesServerUpdateReadyEvent(result, event)
  );
}

export function validateServerUpdateReadyEvent(
  result: ServerSelfUpdateResult,
  event: ServerLifecycleStreamReadyEvent,
): Effect.Effect<void, ServerUpdateTerminalError> {
  if (result.updateId === undefined) return Effect.void;
  const outcome = event.payload.updateOutcome;
  if (
    outcome?.id === result.updateId &&
    outcome.status === "committed" &&
    outcome.targetVersion === result.targetVersion &&
    event.payload.environment.serverVersion === result.targetVersion
  ) {
    return Effect.void;
  }
  return Effect.fail(
    new ServerUpdateTerminalError({
      targetVersion: result.targetVersion,
      status: outcome?.status ?? "failed",
      ...(outcome?.reason === undefined ? {} : { reason: outcome.reason }),
    }),
  );
}

/**
 * Keeps reconnect attempts ~1s apart for the whole update restart.
 *
 * A restart takes the server down for ~15 seconds, but the supervisor's normal
 * backoff assumes an unexpected failure and doubles its delay after each failed
 * attempt, so a 15-second restart can be observed as a ~30-second "Resuming".
 * Nudging on every backoff entry (not just the first)
 * holds the retry cadence flat until the server answers again. The sleep before
 * each nudge is the pacer: a connection that fails instantly re-enters backoff
 * immediately and would otherwise spin a tight retry loop.
 *
 * A newly restarted server can also reject the first environment credential.
 * Authentication blocks need the same paced retry during this known restart;
 * permission and configuration failures remain blocked.
 *
 * Callers fork this as a child of the update command so it is interrupted as
 * soon as the update settles, whether it succeeds, fails, or times out.
 */
export function nudgeReconnectDuringUpdateRestart(input: {
  readonly stateChanges: Stream.Stream<
    {
      readonly phase: string;
      readonly lastFailure?: { readonly reason: string } | null;
    },
    unknown
  >;
  readonly retryNow: Effect.Effect<void>;
  readonly interval?: Duration.Duration;
}): Effect.Effect<void> {
  return input.stateChanges.pipe(
    Stream.filter(
      (state) =>
        state.phase === "backoff" ||
        (state.phase === "blocked" && state.lastFailure?.reason === "authentication"),
    ),
    Stream.runForEach(() =>
      Effect.sleep(input.interval ?? Duration.seconds(1)).pipe(Effect.andThen(input.retryNow)),
    ),
    Effect.timeoutOption(SERVER_UPDATE_RESUME_TIMEOUT),
    Effect.ignore,
  );
}

export function waitForNextEnvironmentReconnect<E>(
  stateChanges: Stream.Stream<{ readonly phase: string }, E>,
): Effect.Effect<void, E> {
  return stateChanges.pipe(
    Stream.dropWhile((state) => state.phase === "connected"),
    Stream.filter((state) => state.phase === "connected"),
    Stream.runHead,
    Effect.asVoid,
  );
}

export const runDesktopCommitWithReconnectObserver = Effect.fn(
  "runDesktopCommitWithReconnectObserver",
)(function* <EState, ECommit>(
  stateChanges: Stream.Stream<{ readonly phase: string }, EState>,
  commit: Effect.Effect<void, ECommit>,
) {
  const armed = yield* Deferred.make<void>();
  const reconnected = yield* Deferred.make<void>();
  const observer = yield* stateChanges.pipe(
    Stream.tap(() => Deferred.succeed(armed, undefined)),
    waitForNextEnvironmentReconnect,
    Effect.andThen(Deferred.succeed(reconnected, undefined)),
    Effect.forkChild,
  );
  yield* Deferred.await(armed);
  const commitExit = yield* commit.pipe(Effect.exit);
  if (Exit.isSuccess(commitExit)) {
    yield* Fiber.interrupt(observer);
    return;
  }
  if (!isLegacyUpdateHandoffLoss(commitExit.cause)) {
    yield* Fiber.interrupt(observer);
    return yield* Effect.failCause(commitExit.cause);
  }
  yield* Deferred.await(reconnected).pipe(Effect.timeout(SERVER_UPDATE_RESUME_TIMEOUT));
  return yield* Effect.failCause(commitExit.cause);
});

export const waitForDesktopUpdateTarget = Effect.fn("waitForDesktopUpdateTarget")(function* <
  EReady,
  ECommit,
>(
  targetVersion: string,
  nextReady: Effect.Effect<ServerLifecycleStreamReadyEvent, EReady>,
  retryCommit: Effect.Effect<void, ECommit>,
  maxCommitAttempts = 3,
): Effect.fn.Return<ServerLifecycleStreamReadyEvent, EReady | ECommit | ServerUpdateTerminalError> {
  for (let attempt = 1; attempt <= maxCommitAttempts; attempt += 1) {
    const ready = yield* nextReady;
    if (ready.payload.environment.serverVersion === targetVersion) return ready;
    if (attempt === maxCommitAttempts) break;
    const retryExit = yield* retryCommit.pipe(Effect.exit);
    if (Exit.isSuccess(retryExit)) break;
    if (!isLegacyUpdateHandoffLoss(retryExit.cause)) {
      return yield* Effect.failCause(retryExit.cause);
    }
  }
  return yield* new ServerUpdateTerminalError({
    targetVersion,
    status: "failed",
    reason: "The desktop app resumed without installing the prepared update.",
  });
});

/**
 * "resuming" means the server has its update and restarts without this
 * client. A desktop app update is not there yet when its prepare step
 * completes: the client still has to commit it, so it stays "installing".
 */
export function serverUpdateStateForProgressEvent(
  fromVersion: string,
  targetVersion: string,
  event: ServerSelfUpdateProgressEvent,
): Extract<ServerUpdateState, { status: "running" }> {
  return {
    status: "running",
    stage:
      event.type !== "complete"
        ? event.stage
        : event.result.method === "desktop-app" && event.result.desktopUpdateToken !== undefined
          ? "installing"
          : "resuming",
    fromVersion,
    targetVersion,
  };
}

export function serverUpdateStateForServerVersion(
  state: ServerUpdateState,
  serverVersion: string | null,
): ServerUpdateState {
  return state.status === "idle" ||
    state.status === "running" ||
    serverVersion === null ||
    state.fromVersion === serverVersion
    ? state
    : IDLE_SERVER_UPDATE_STATE;
}

export function serverUpdateFailureMessage(error: unknown): string {
  return failureMessage(error, "The update failed.");
}

function isRpcSocketError(error: unknown): boolean {
  if (!isRpcClientError(error)) {
    return false;
  }
  switch (error.reason._tag) {
    case "SocketReadError":
    case "SocketWriteError":
    case "SocketCloseError":
      return true;
    default:
      return false;
  }
}

export function isLegacyUpdateHandoffLoss(cause: Cause.Cause<unknown>): boolean {
  if (Cause.hasInterruptsOnly(cause)) {
    return true;
  }
  return (
    cause.reasons.length > 0 &&
    cause.reasons.every((reason) => Cause.isFailReason(reason) && isRpcSocketError(reason.error))
  );
}

export function resolveServerUpdateProgressResult<E>(
  targetVersion: string,
  terminal: Option.Option<ServerSelfUpdateResult>,
  streamExit: Exit.Exit<void, E>,
): Effect.Effect<ServerSelfUpdateResult, E | ServerUpdateProgressIncompleteError> {
  if (
    Option.isSome(terminal) &&
    (Exit.isSuccess(streamExit) || isLegacyUpdateHandoffLoss(streamExit.cause))
  ) {
    return Effect.succeed(terminal.value);
  }
  if (Exit.isFailure(streamExit)) {
    return Effect.failCause(streamExit.cause);
  }
  return Effect.fail(new ServerUpdateProgressIncompleteError({ targetVersion }));
}

/**
 * For a feed that must last as long as its computer. Without this one refusal, such as a settings
 * file that could not be read at that moment, would end it for good, also for every later connection.
 */
const askAgainAfterRefusal = (message: string) => ({
  onExpectedFailure: (cause: Cause.Cause<unknown>) =>
    Effect.logWarning(message, { cause: Cause.pretty(cause) }),
  retryExpectedFailureAfter: Duration.seconds(1),
});
const LIFECYCLE_FEED = askAgainAfterRefusal("The server refused its status feed.");

const cachedConfigSnapshotEvent = (config: ServerConfig): ServerConfigStreamEvent => ({
  version: 1,
  type: "snapshot",
  config,
});

export interface ServerConfigSubscriptionOptions {
  readonly environmentThemes?: boolean;
  readonly chatTabs?: boolean;
  readonly usageLimitSources?: boolean;
  readonly usageLimitsCommand?: boolean;
  readonly compactProviders?: boolean;
}

/** Caches that persist a boot digest need the one from this exact projection. */
export type SaveServerConfig = (
  environmentId: EnvironmentId,
  config: ServerConfig,
  digest?: string,
) => Effect.Effect<void, Persistence.ConnectionPersistenceError>;

export const makeEnvironmentServerConfigState = Effect.fn("EnvironmentServerConfigState.make")(
  function* (subscription: ServerConfigSubscriptionOptions) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const cache = yield* Persistence.EnvironmentCacheStore;
    const environmentId = supervisor.target.environmentId;
    const cachedConfig = yield* cache.loadServerConfig(environmentId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not load cached server configuration.").pipe(
          Effect.annotateLogs({
            environmentId,
            ...safeErrorLogAttributes(error),
          }),
          Effect.as(Option.none<ServerConfig>()),
        ),
      ),
    );
    const state = yield* SubscriptionRef.make<Option.Option<ServerConfigProjection>>(
      // Stripped on load as well as on save: a cache written by an earlier
      // build can still carry published themes.
      Option.map(cachedConfig, (cached) => {
        const config = withoutEnvironmentThemes(cached);
        return { config, latestEvent: cachedConfigSnapshotEvent(config), source: "cache" as const };
      }),
    );
    const saveConfig: SaveServerConfig = cache.saveServerConfig;
    type Write = {
      readonly save: ReturnType<SaveServerConfig>;
      readonly digest: string | undefined;
    };
    const persistence = yield* Queue.sliding<Write>(1);
    const pendingPersistence = yield* Ref.make<Option.Option<Write>>(Option.none());
    let configDigest: string | undefined;
    // The session saves a digest as soon as it arrives, up to ten seconds before the settings it
    // stands for are written. An app closed in between would claim settings it never saved and
    // keep showing the old ones, so the saved digest is taken back until they are.
    const cursors = yield* Persistence.BootSyncCursorStore;
    const persist = Effect.fn("EnvironmentServerConfigState.persist")(function* (write: Write) {
      return yield* write.save.pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("Could not persist cached server configuration.").pipe(
            Effect.annotateLogs({
              environmentId,
              ...safeErrorLogAttributes(error),
            }),
            Effect.as(false),
          ),
        ),
      );
    });

    const persistPending = Effect.fn("EnvironmentServerConfigState.persistPending")(function* (
      write: Write,
    ) {
      if (supervisor.isRemoved?.() === true || !(yield* persist(write))) {
        return;
      }
      const settled = yield* Ref.modify(pendingPersistence, (pending) =>
        Option.isSome(pending) && pending.value === write
          ? [true, Option.none()]
          : [false, pending],
      );
      // Another session may have saved a different digest or removed the computer.
      if (settled && write.digest && cursors.readSync(environmentId)?.serverConfigDigest === "") {
        yield* cursors.save(environmentId, { serverConfigDigest: write.digest });
      }
    });

    yield* Effect.addFinalizer(() =>
      Ref.get(pendingPersistence).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: persistPending,
          }),
        ),
      ),
    );

    yield* runCachePersistence(persistence, persistPending).pipe(Effect.forkScoped);

    yield* subscribe(
      WS_METHODS.subscribeServerConfig,
      {
        ...(subscription.environmentThemes === true ? { environmentThemes: true } : {}),
        ...(subscription.chatTabs === true ? { chatTabs: true } : {}),
        ...(subscription.usageLimitSources === true ? { usageLimitSources: true } : {}),
        ...(subscription.usageLimitsCommand === true ? { usageLimitsCommand: true } : {}),
        ...(subscription.compactProviders === true ? { compactProviders: true } : {}),
      },
      askAgainAfterRefusal("The server refused its settings feed."),
    ).pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          const next = applyServerConfigProjection(yield* SubscriptionRef.get(state), event);
          if (Option.isNone(next)) {
            return;
          }
          // Themes, usage sources and storage are stripped from the cache.
          // Still give an earlier pending or failed write its usual retry.
          const liveOnly =
            event.type === "environmentThemesUpdated" || event.type === "usageLimitSourcesUpdated";
          if (!liveOnly && event.type !== "chatTabsUpdated") {
            configDigest =
              "configDigest" in event && typeof event.configDigest === "string"
                ? savedDigest(event.configDigest)
                : undefined;
          }
          // The session may already have received a newer digest by the time the queue drains.
          const write = liveOnly
            ? Option.getOrUndefined(yield* Ref.get(pendingPersistence))
            : {
                digest: configDigest,
                save: saveConfig(
                  environmentId,
                  withoutEnvironmentThemes(next.value.config),
                  configDigest,
                ),
              };
          if (write && !liveOnly) {
            yield* Ref.set(pendingPersistence, Option.some(write));
            if (cursors.readSync(environmentId)?.serverConfigDigest) {
              yield* cursors.save(environmentId, { serverConfigDigest: "" });
            }
          }
          yield* SubscriptionRef.set(state, next);
          if (write) yield* Queue.offer(persistence, write);
        }),
      ),
      Effect.forkScoped,
    );

    return state;
  },
);

function serverConfigStateChanges(
  environmentId: EnvironmentId,
  subscription: ServerConfigSubscriptionOptions,
) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(
      makeEnvironmentServerConfigState(subscription).pipe(
        Effect.map((state) =>
          SubscriptionRef.changes(state).pipe(
            Stream.filterMap((projection) =>
              Option.match(projection, {
                onNone: () => Result.failVoid,
                onSome: (value) => Result.succeed(value),
              }),
            ),
          ),
        ),
      ),
    ),
  );
}

export interface EnvironmentServerWelcomeState {
  readonly currentSession: RpcSession | null;
  readonly welcomeSession: RpcSession | null;
  readonly welcome: ServerLifecycleWelcomePayload | null;
}

interface EnvironmentServerLifecycleState extends EnvironmentServerWelcomeState {
  readonly legacyThreadMigration: Option.Option<ServerLifecycleLegacyThreadMigrationPayload>;
  readonly legacyThreadMigrationSession: RpcSession | null;
}

const EMPTY_SERVER_LIFECYCLE_STATE: EnvironmentServerLifecycleState = {
  currentSession: null,
  welcomeSession: null,
  welcome: null,
  legacyThreadMigration: Option.none(),
  legacyThreadMigrationSession: null,
};

export function applyServerWelcomeEvent(
  current: EnvironmentServerWelcomeState,
  session: RpcSession,
  event: {
    readonly type: "welcome" | "ready" | "legacyThreadMigration";
    readonly payload: unknown;
  },
): EnvironmentServerWelcomeState {
  return event.type === "welcome" && current.currentSession === session
    ? {
        ...current,
        welcomeSession: session,
        welcome: event.payload as ServerLifecycleWelcomePayload,
      }
    : current;
}

function applyServerLifecycleEvent(
  current: EnvironmentServerLifecycleState,
  session: RpcSession,
  event: {
    readonly type: "welcome" | "ready" | "legacyThreadMigration";
    readonly payload: unknown;
  },
): EnvironmentServerLifecycleState {
  if (current.currentSession !== session) return current;
  switch (event.type) {
    case "welcome":
      return {
        ...current,
        welcomeSession: session,
        welcome: event.payload as ServerLifecycleWelcomePayload,
      };
    case "ready":
      // A server that is moving old chats says so before it is ready. After a restart that
      // finished them it says nothing, so what the one before said is over.
      return current.legacyThreadMigrationSession === session ||
        Option.isNone(current.legacyThreadMigration)
        ? current
        : { ...current, legacyThreadMigration: Option.none() };
    case "legacyThreadMigration":
      return {
        ...current,
        legacyThreadMigrationSession: session,
        legacyThreadMigration: Option.some(
          event.payload as ServerLifecycleLegacyThreadMigrationPayload,
        ),
      };
  }
}

export function resolveServerWelcomeState(
  state: EnvironmentServerWelcomeState,
): ServerLifecycleWelcomePayload | null {
  return state.currentSession === state.welcomeSession ? state.welcome : null;
}

export const makeEnvironmentServerWelcomeState = Effect.fn("EnvironmentServerLifecycleState.make")(
  function* () {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const initialSession = Option.getOrNull(yield* SubscriptionRef.get(supervisor.session));
    const state = yield* SubscriptionRef.make<EnvironmentServerLifecycleState>({
      ...EMPTY_SERVER_LIFECYCLE_STATE,
      currentSession: initialSession,
    });

    const updateWithCurrentSession = Effect.fn(
      "EnvironmentServerLifecycleState.updateWithCurrentSession",
    )(function* (
      update: (
        current: EnvironmentServerLifecycleState,
        currentSession: RpcSession | null,
      ) => EnvironmentServerLifecycleState,
    ) {
      return yield* SubscriptionRef.modifyEffect(state, (current) =>
        SubscriptionRef.get(supervisor.session).pipe(
          Effect.map(
            (latestSession) =>
              [undefined, update(current, Option.getOrNull(latestSession))] as const,
          ),
        ),
      );
    });

    yield* SubscriptionRef.changes(supervisor.session).pipe(
      Stream.runForEach(() =>
        updateWithCurrentSession((current, currentSession) =>
          current.currentSession === currentSession ? current : { ...current, currentSession },
        ),
      ),
      Effect.forkScoped,
    );

    yield* subscribeDynamicWithSession(
      WS_METHODS.subscribeServerLifecycle,
      Effect.fn("EnvironmentServerLifecycleState.makeSubscribeInput")(function* (session) {
        yield* updateWithCurrentSession((current, currentSession) =>
          currentSession === session
            ? {
                ...current,
                currentSession,
                welcomeSession: session,
                welcome: null,
              }
            : current.currentSession === currentSession
              ? current
              : { ...current, currentSession },
        );
        return {};
      }),
      LIFECYCLE_FEED,
    ).pipe(
      Stream.runForEach(([session, event]) =>
        updateWithCurrentSession((current, currentSession) =>
          applyServerLifecycleEvent(
            current.currentSession === currentSession ? current : { ...current, currentSession },
            session,
            event,
          ),
        ),
      ),
      Effect.forkScoped,
    );

    return state;
  },
);

function serverLifecycleStateChanges(environmentId: EnvironmentId) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(
      makeEnvironmentServerWelcomeState().pipe(
        Effect.map((state) =>
          SubscriptionRef.changes(state).pipe(Stream.changesWith((a, b) => a === b)),
        ),
      ),
    ),
  );
}

function mapLifecycleResult<A, E>(
  result: AsyncResult.AsyncResult<EnvironmentServerLifecycleState, E>,
  select: (state: EnvironmentServerLifecycleState) => A | null,
): AsyncResult.AsyncResult<A, E> {
  return AsyncResult.flatMap(result, (state): AsyncResult.AsyncResult<A, E> => {
    const value = select(state);
    if (value === null) return AsyncResult.initial(result.waiting);
    return result._tag === "Success"
      ? AsyncResult.success(value, result)
      : AsyncResult.success(value, { waiting: result.waiting });
  });
}

export function resolveServerConfigValue(
  projection: ServerConfigProjection | null,
  initialConfig: ServerConfig | null,
): ServerConfig | null {
  if (
    projection?.source === "live" &&
    (initialConfig === null ||
      projection.config.environment.serverVersion === initialConfig.environment.serverVersion)
  ) {
    return projection.config;
  }
  return initialConfig ?? projection?.config ?? null;
}

/** How often an open run history looks again for runs that ended. */
const SCHEDULED_TASK_HISTORY_REFRESH_MS = 5_000;

export function createServerEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore | R,
    E
  >,
  options: {
    readonly initialConfigValueAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<ServerConfig | null>;
    /**
     * Whether this surface renders themes the environment publishes. Mobile
     * keeps its own appearance settings, so it neither asks for the stream nor
     * receives the payload.
     */
    readonly environmentThemes?: boolean;
    readonly chatTabs?: boolean;
    /** Whether this surface renders quota from configured usage-limit sources. */
    readonly usageLimitSources?: boolean;
    readonly usageLimitsCommand?: boolean;
    readonly compactProviders?: boolean;
  },
) {
  const configScheduler = createAtomCommandScheduler();
  // Updates stay serial end-to-end, but only their handoff phase occupies the config lane.
  const updateScheduler = createAtomCommandScheduler();
  // Installing a program takes minutes, which settings must not wait for. An app update still does.
  const providerUpdateScheduler = createAtomCommandScheduler();
  const configConcurrency = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  const configProjectionFamily = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(
        serverConfigStateChanges(environmentId, {
          ...(options.environmentThemes === true ? { environmentThemes: true } : {}),
          ...(options.chatTabs === true ? { chatTabs: true } : {}),
          ...(options.usageLimitSources === true ? { usageLimitSources: true } : {}),
          ...(options.usageLimitsCommand === true ? { usageLimitsCommand: true } : {}),
          ...(options.compactProviders === true ? { compactProviders: true } : {}),
        }),
      )
      .pipe(
        Atom.setIdleTTL(5 * 60_000),
        Atom.withLabel(`environment-data:server:config-projection:${environmentId}`),
      ),
  );
  const configProjection = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: EnvironmentRpcInput<typeof WS_METHODS.subscribeServerConfig>;
  }) => configProjectionFamily(target.environmentId);
  const emptyConfigAtom = Atom.make<ServerConfig | null>(null).pipe(
    Atom.withLabel("environment-data:server:config:empty"),
  );
  const configValueAtom = Atom.family((environmentId: EnvironmentId | null) => {
    if (environmentId === null) {
      return emptyConfigAtom;
    }
    return Atom.make((get): ServerConfig | null => {
      const projection = Option.getOrNull(
        AsyncResult.value(get(configProjection({ environmentId, input: {} }))),
      );
      return resolveServerConfigValue(
        projection,
        get(options.initialConfigValueAtom(environmentId)),
      );
    }).pipe(Atom.withLabel(`environment-data:server:config:${environmentId}`));
  });
  const updateStateValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      serverUpdateStateForServerVersion(
        get(serverUpdateStateAtom(environmentId)),
        get(configValueAtom(environmentId))?.environment.serverVersion ?? null,
      ),
    ).pipe(Atom.withLabel(`environment-data:server:update-state-value:${environmentId}`)),
  );
  const updateStateAtom = (environmentId: EnvironmentId | null) =>
    environmentId === null ? EMPTY_SERVER_UPDATE_STATE_ATOM : updateStateValueAtom(environmentId);
  const updateServer = createRuntimeCommand<
    EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore | R,
    E,
    ServerUpdateTarget,
    ServerSelfUpdateResult,
    unknown
  >(runtime, {
    label: "environment-data:server:update-server",
    scheduler: updateScheduler,
    concurrency: configConcurrency,
    execute: (target, atomRegistry) => {
      const stateAtom = serverUpdateStateAtom(target.environmentId);
      let targetVersion = target.input.targetVersion;
      let fromVersion =
        atomRegistry.get(configValueAtom(target.environmentId))?.environment.serverVersion ??
        targetVersion;
      let currentStage: ServerUpdateStage = "downloading";
      let desktopCommitLostTransport = false;
      atomRegistry.set(stateAtom, {
        status: "running",
        stage: currentStage,
        fromVersion,
        targetVersion,
      });

      return Effect.gen(function* () {
        const environmentRegistry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const desktopCommitStarting = yield* Deferred.make<void>();
        const desktopReconnectObserverArmed = yield* Deferred.make<void>();
        const desktopReconnected = yield* Deferred.make<void>();
        yield* Deferred.await(desktopCommitStarting).pipe(
          Effect.andThen(
            environmentRegistry.stateChanges(target.environmentId).pipe(
              Stream.tap(() => Deferred.succeed(desktopReconnectObserverArmed, undefined)),
              Stream.dropWhile((state) => state.phase === "connected"),
              Stream.filter((state) => state.phase === "connected"),
              Stream.runHead,
            ),
          ),
          Effect.andThen(Deferred.succeed(desktopReconnected, undefined)),
          Effect.forkChild,
        );
        const result = yield* scheduleAtomCommandEffect(
          atomRegistry,
          configScheduler,
          configConcurrency,
          target,
          Effect.gen(function* () {
            const currentConfig = atomRegistry.get(configValueAtom(target.environmentId));
            fromVersion = currentConfig?.environment.serverVersion ?? targetVersion;
            atomRegistry.set(stateAtom, {
              status: "running",
              stage: currentStage,
              fromVersion,
              targetVersion,
            });

            const supportsProgress =
              currentConfig?.environment.capabilities.serverSelfUpdateProgress === true;
            const download = supportsProgress
              ? Effect.gen(function* () {
                  const terminal = yield* Ref.make<Option.Option<ServerSelfUpdateResult>>(
                    Option.none(),
                  );
                  const streamExit = yield* environmentRegistry
                    .runStream(
                      target.environmentId,
                      runStream(WS_METHODS.serverUpdateServerWithProgress, target.input),
                    )
                    .pipe(
                      Stream.runForEach((event) =>
                        Effect.sync(() => {
                          const state = serverUpdateStateForProgressEvent(
                            fromVersion,
                            targetVersion,
                            event,
                          );
                          currentStage = state.stage;
                          atomRegistry.set(stateAtom, state);
                        }).pipe(
                          Effect.andThen(
                            event.type === "complete"
                              ? Ref.set(terminal, Option.some(event.result))
                              : Effect.void,
                          ),
                        ),
                      ),
                      Effect.exit,
                    );
                  return yield* resolveServerUpdateProgressResult(
                    targetVersion,
                    yield* Ref.get(terminal),
                    streamExit,
                  );
                })
              : Effect.gen(function* () {
                  const selfUpdateMethod = currentConfig?.environment.capabilities.serverSelfUpdate;
                  const exit = yield* environmentRegistry
                    .run(target.environmentId, request(WS_METHODS.serverUpdateServer, target.input))
                    .pipe(Effect.exit);
                  if (Exit.isSuccess(exit)) {
                    return exit.value;
                  }
                  if (
                    (selfUpdateMethod === "boot-service" || selfUpdateMethod === "respawn") &&
                    isLegacyUpdateHandoffLoss(exit.cause)
                  ) {
                    // Older servers can tear down the transport before their
                    // unary acknowledgement arrives. Treat only that transport
                    // loss as a handoff, then prove it by waiting for target ready.
                    return { targetVersion, method: selfUpdateMethod };
                  }
                  return yield* Effect.failCause(exit.cause);
                });
            // The computer stops an update whose client is gone, so a dropped connection ends it.
            const updateResult: ServerSelfUpdateResult = yield* environmentRegistry.run(
              target.environmentId,
              failWhenConnectionDrops(download),
            );

            if (
              updateResult.method === "desktop-app" &&
              updateResult.desktopUpdateToken !== undefined
            ) {
              yield* Deferred.succeed(desktopCommitStarting, undefined);
              yield* Deferred.await(desktopReconnectObserverArmed);
              const commitExit = yield* environmentRegistry
                .run(
                  target.environmentId,
                  request(WS_METHODS.serverCommitDesktopUpdate, {
                    requestId: updateResult.desktopUpdateToken,
                  }),
                )
                .pipe(Effect.exit);
              if (Exit.isFailure(commitExit) && !isLegacyUpdateHandoffLoss(commitExit.cause)) {
                return yield* Effect.failCause(commitExit.cause);
              }
              desktopCommitLostTransport = Exit.isFailure(commitExit);
            }

            targetVersion = updateResult.targetVersion;

            currentStage = "resuming";
            atomRegistry.set(stateAtom, {
              status: "running",
              stage: currentStage,
              fromVersion,
              targetVersion,
            });
            return updateResult;
          }),
        ).pipe((handoff) =>
          scheduleAtomCommandEffect(
            atomRegistry,
            providerUpdateScheduler,
            configConcurrency,
            target,
            handoff,
          ),
        );

        // A computer that is removed meanwhile never reports back here.
        const removed = SubscriptionRef.changes(environmentRegistry.entries).pipe(
          Stream.filter((entries) => !entries.has(target.environmentId)),
          Stream.runHead,
          Effect.andThen(
            new EnvironmentRegistry.EnvironmentNotRegisteredError({
              environmentId: target.environmentId,
            }),
          ),
        );

        // The update restart is intentional and the server stays unreachable
        // for the whole restart, so hold the retry cadence flat instead of
        // letting the supervisor climb its backoff ladder.
        yield* nudgeReconnectDuringUpdateRestart({
          stateChanges: environmentRegistry.stateChanges(target.environmentId),
          retryNow: environmentRegistry.retryNow(target.environmentId),
        }).pipe(Effect.forkChild);

        if (result.method === "desktop-app" && desktopCommitLostTransport) {
          yield* Deferred.await(desktopReconnected).pipe(
            Effect.timeout(SERVER_UPDATE_RESUME_TIMEOUT),
            Effect.raceFirst(removed),
          );
        }

        const waitForReady = environmentRegistry
          .followStream(
            target.environmentId,
            subscribe(WS_METHODS.subscribeServerLifecycle, {}, LIFECYCLE_FEED),
          )
          .pipe(
            Stream.filter(
              (event): event is ServerLifecycleStreamReadyEvent =>
                event.type === "ready" && matchesServerUpdateResumeEvent(result, event),
            ),
            Stream.runHead,
            Effect.timeoutOption(SERVER_UPDATE_RESUME_TIMEOUT),
            Effect.map(Option.flatten),
          );
        const nextReady = waitForReady.pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                new ServerUpdateResumeTimeoutError({
                  environmentId: target.environmentId,
                  targetVersion,
                }),
              onSome: Effect.succeed,
            }),
          ),
        );
        const desktopUpdateToken = result.desktopUpdateToken;
        const resumed = yield* (
          result.method === "desktop-app" && desktopUpdateToken !== undefined
            ? waitForDesktopUpdateTarget(
                result.targetVersion,
                nextReady,
                runDesktopCommitWithReconnectObserver(
                  environmentRegistry.stateChanges(target.environmentId),
                  environmentRegistry
                    .run(
                      target.environmentId,
                      request(WS_METHODS.serverCommitDesktopUpdate, {
                        requestId: desktopUpdateToken,
                      }),
                    )
                    .pipe(Effect.asVoid),
                ),
              )
            : nextReady
        ).pipe(Effect.raceFirst(removed));
        yield* validateServerUpdateReadyEvent(result, resumed);

        atomRegistry.set(stateAtom, IDLE_SERVER_UPDATE_STATE);
        return result;
      }).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit)) {
              return;
            }
            const error = Cause.squash(exit.cause);
            if (Cause.hasInterruptsOnly(exit.cause) || isNotRegistered(error)) {
              atomRegistry.set(stateAtom, IDLE_SERVER_UPDATE_STATE);
              return;
            }
            atomRegistry.set(stateAtom, {
              status: "failed",
              stage: currentStage,
              fromVersion,
              targetVersion,
              message: serverUpdateFailureMessage(error),
            });
          }),
        ),
      );
    },
  });
  const settingsValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(configValueAtom(environmentId))?.settings ?? null).pipe(
      Atom.withLabel(`environment-data:server:settings:${environmentId}`),
    ),
  );
  const usagePricesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const overrides = get(settingsValueAtom(environmentId))?.usagePriceOverrides ?? {};
      // Only changed prices should trigger another transcript scan. Settings
      // snapshots can recreate the same mapping in a different property order.
      return JSON.stringify(
        Object.keys(overrides)
          .sort()
          .map((model) => {
            const price = overrides[model]!;
            return [
              model,
              price.inputCostPerMillionTokens,
              price.outputCostPerMillionTokens,
              price.cacheReadCostPerMillionTokens,
              price.cacheWriteCostPerMillionTokens,
            ];
          }),
      );
    }).pipe(Atom.withLabel(`environment-data:server:usage-prices:${environmentId}`)),
  );
  const usageScanSettingsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const settings = get(settingsValueAtom(environmentId));
      const aliases = settings?.usageModelAliases ?? {};
      return JSON.stringify([
        get(usagePricesAtom(environmentId)),
        Object.keys(aliases)
          .sort()
          .map((model) => [model, aliases[model]]),
        settings?.cursorKeychainUsageEnabled ?? false,
      ]);
    }).pipe(Atom.withLabel(`environment-data:server:usage-scan-settings:${environmentId}`)),
  );
  const providersValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(configValueAtom(environmentId))?.providers ?? null).pipe(
      Atom.withLabel(`environment-data:server:providers:${environmentId}`),
    ),
  );
  const canonicalValue = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonicalValue);
    if (value !== null && typeof value === "object") {
      return Object.keys(value)
        .sort()
        .map((key) => [key, canonicalValue((value as Record<string, unknown>)[key])]);
    }
    return value;
  };
  const agentTokenCostSettingsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const settings = get(settingsValueAtom(environmentId));
      const behavior = agentBehaviorLevels(settings?.agentBehavior);
      const providers = get(providersValueAtom(environmentId)) ?? [];
      return JSON.stringify([
        behavior.subagents,
        behavior.questions,
        behavior.verification,
        behavior.replies,
        canonicalValue(settings?.agentToolPolicy ?? null),
        settings?.subagentGrading ?? true,
        settings?.teamBoardHandOffs === true,
        settings?.enableAgentBrowserAccess ?? true,
        Boolean(settings?.enableDeviceSupport && settings?.enableAgentDeviceAccess),
        settings?.workflowsBeta === true,
        Boolean(settings?.bots?.enabled && (settings?.bots?.list.length ?? 0) > 0),
        (settings?.modelRankings ?? [])
          .filter((category) => category.entries.length > 0)
          .map((category) => category.id)
          .sort(),
        // The version too: OpenCode and Pi send different tool lists across versions.
        providers
          .filter((provider) => provider.enabled)
          .map((provider) => `${provider.driver}:${provider.instanceId}:${provider.version ?? ""}`)
          .sort(),
      ]);
    }).pipe(Atom.withLabel(`environment-data:server:agent-token-cost-settings:${environmentId}`)),
  );
  // Changes only when what `tools.list` reads does: MCP/skill settings or providers' skill scans.
  const toolsListInputs = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const settings = get(settingsValueAtom(environmentId));
      const providers = get(providersValueAtom(environmentId));
      return {
        mcpServers: settings?.mcpServers ?? null,
        disabledSkills: settings?.disabledSkills ?? null,
        projectToolOverrides:
          settings === null
            ? null
            : Object.fromEntries(
                Object.entries(settings.projectSettingsOverrides).flatMap(
                  ([projectId, override]) =>
                    override.mcpServers === undefined && override.disabledSkills === undefined
                      ? []
                      : [
                          [
                            projectId,
                            {
                              mcpServers: override.mcpServers,
                              disabledSkills: override.disabledSkills,
                            },
                          ],
                        ],
                ),
              ),
        providers:
          providers?.map((provider) => ({
            instanceId: provider.instanceId,
            enabled: provider.enabled,
            skills: provider.skills,
            workspaceSnapshots: provider.workspaceSnapshots?.map((snapshot) => ({
              cwd: snapshot.cwd,
              skills: snapshot.skills,
            })),
          })) ?? null,
      };
    }).pipe(Atom.withEquality(sameData)),
  );
  const lifecycleStateFamily = Atom.family((environmentId: EnvironmentId) =>
    runtime
      .atom(serverLifecycleStateChanges(environmentId), {
        initialValue: EMPTY_SERVER_LIFECYCLE_STATE,
      })
      .pipe(
        Atom.setIdleTTL(5 * 60_000),
        Atom.withLabel(`environment-data:server:lifecycle-state:${environmentId}`),
      ),
  );
  const welcomeFamily = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      mapLifecycleResult(get(lifecycleStateFamily(environmentId)), resolveServerWelcomeState),
    ).pipe(
      Atom.withEquality(Equal.equals),
      Atom.withLabel(`environment-data:server:welcome:${environmentId}`),
    ),
  );
  const legacyThreadMigrationFamily = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      mapLifecycleResult(get(lifecycleStateFamily(environmentId)), (state) =>
        Option.getOrNull(state.legacyThreadMigration),
      ),
    ).pipe(
      Atom.withEquality(Equal.equals),
      Atom.withLabel(`environment-data:server:legacy-thread-migration:${environmentId}`),
    ),
  );
  const welcome = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: EnvironmentRpcInput<typeof WS_METHODS.subscribeServerLifecycle>;
  }) => welcomeFamily(target.environmentId);
  const legacyThreadMigration = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: EnvironmentRpcInput<typeof WS_METHODS.subscribeServerLifecycle>;
  }) => legacyThreadMigrationFamily(target.environmentId);
  const updateSettings = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:server:update-settings",
    tag: WS_METHODS.serverUpdateSettings,
    scheduler: configScheduler,
    concurrency: configConcurrency,
  });
  const sideChatState = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:side-chat:state",
    tag: WS_METHODS.sideChatSubscribe,
    idleTtlMs: 0,
    resubscribeOnWakeup: true,
    transform: decodeSideChatStream,
  });

  /** Live scheduled-task list: snapshot on subscribe, fresh list after every server-side change. */
  const scheduledTasksLive = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:server:scheduled-tasks:live",
    tag: WS_METHODS.scheduledTasksSubscribe,
  });

  return {
    configValueAtom,
    casualVoice: createEnvironmentRpcCommand(runtime, {
      label: "casual-voice",
      tag: WS_METHODS.casualVoice,
    }),
    requestModelChange: createEnvironmentRpcCommand(runtime, {
      label: "model-manager:request",
      tag: WS_METHODS.modelManagerRequest,
    }),
    threadLinksCommand: createEnvironmentRpcCommand(runtime, {
      label: "thread-links:command",
      tag: WS_METHODS.threadLinksCommand,
    }),
    threadLinksRemote: createEnvironmentRpcCommand(runtime, {
      label: "thread-links:remote",
      tag: WS_METHODS.threadLinksRemote,
    }),
    threadLinksEdits: createEnvironmentRpcCommand(runtime, {
      label: "thread-links:edits",
      tag: WS_METHODS.threadLinksEdits,
    }),
    chatTabsCommand: createEnvironmentRpcCommand(runtime, {
      label: "chat-tabs:command",
      tag: WS_METHODS.chatTabsCommand,
    }),
    chatControlsCommand: createEnvironmentRpcCommand(runtime, {
      label: "chat-controls:command",
      tag: WS_METHODS.chatControlsCommand,
    }),
    firstSubagentVerdict: createEnvironmentRpcCommand(runtime, {
      label: "chat-controls:first-subagent-verdict",
      tag: WS_METHODS.chatControlsFirstSubagentVerdict,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.threadId}`,
      },
    }),
    runStorageCleanup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:run-storage-cleanup",
      tag: WS_METHODS.serverRunStorageCleanup,
      concurrency: {
        mode: "singleFlight",
        // Reopening Storage can start a different action while a review is still running.
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.action, input.previewId, input.path]),
      },
    }),
    storageCleanupReport: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:storage-cleanup-report",
      tag: WS_METHODS.serverGetStorageCleanupReport,
      idleTtlMs: 0,
    }),
    /** Free space and the size of the chats; read again each time the page opens. */
    storageUse: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:storage-use",
      tag: WS_METHODS.serverGetStorageUse,
      staleTimeMs: 0,
    }),
    /** The same with the size of every folder, which keeps the disk busy for a while. */
    measureStorageUse: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:measure-storage-use",
      tag: WS_METHODS.serverGetStorageUse,
      execute: ({
        signal,
        ...input
      }: EnvironmentRpcInput<typeof WS_METHODS.serverGetStorageUse> & {
        readonly signal: AbortSignal;
      }) => whileOpen(requestGuarded(WS_METHODS.serverGetStorageUse, input), signal),
    }),
    updateStateAtom,
    settingsValueAtom,
    providersValueAtom,
    updateHarnessDefaults: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:harness-defaults:update",
      tag: WS_METHODS.harnessDefaultsUpdate,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    harnessDefaultsState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:harness-defaults:state",
      tag: WS_METHODS.harnessDefaultsSubscribe,
      idleTtlMs: 0,
    }),
    outsideAgentsCommand: createEnvironmentRpcCommand(runtime, {
      label: "outside-agents:command",
      tag: WS_METHODS.outsideAgentsCommand,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    outsideAgentsState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "outside-agents:state",
      tag: WS_METHODS.outsideAgentsSubscribe,
      idleTtlMs: 0,
    }),
    mutateNotes: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:notes:mutate",
      tag: WS_METHODS.notesMutate,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    sharedSkillsList: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shared-skills:list",
      tag: WS_METHODS.sharedSkillsList,
      onSuccess: (target, _registry, result) =>
        Effect.sync(() => publishSharedSkillsCatalog(target.environmentId, result)),
    }),
    sharedSkillsCommand: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shared-skills:command",
      tag: WS_METHODS.sharedSkillsCommand,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
      onSuccess: (target, _registry, result) =>
        Effect.sync(() => publishSharedSkillsCatalog(target.environmentId, result)),
    }),
    notesState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:notes:state",
      tag: WS_METHODS.notesSubscribe,
      idleTtlMs: 0,
    }),
    // Workflows (Beta). Kept briefly so moving between the list, editor and a run reuses one stream.
    workflowsState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:workflows:state",
      tag: WS_METHODS.workflowsSubscribe,
      idleTtlMs: 15_000,
    }),
    mutateWorkflows: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:workflows:mutate",
      tag: WS_METHODS.workflowsMutate,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    compileWorkflow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:workflows:compile",
      tag: WS_METHODS.workflowsCompile,
    }),
    startWorkflow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:workflows:start",
      tag: WS_METHODS.workflowsStart,
    }),
    // Bots' memory, watches and held updates. Opened only while Settings > Bots is on with a bot.
    botsState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:bots:state",
      tag: WS_METHODS.botsSubscribe,
      idleTtlMs: 15_000,
    }),
    mutateBots: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:bots:mutate",
      tag: WS_METHODS.botsMutate,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
    // Side chats (`/btw` on Claude, `/side` on Codex) recover by thread.
    openSideChat: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:side-chat:open",
      tag: WS_METHODS.sideChatOpen,
      execute: ({
        resendAfterSocketLoss,
        ...input
      }: EnvironmentRpcInput<typeof WS_METHODS.sideChatOpen> & {
        readonly resendAfterSocketLoss?: boolean;
      }) => {
        const attempt = requestGuarded(WS_METHODS.sideChatOpen, input);
        return resendAfterSocketLoss && input.messageId
          ? sendWithSocketRecovery(attempt)
          : withSendTimeout(attempt);
      },
    }),
    sendSideChat: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:side-chat:send",
      tag: WS_METHODS.sideChatSend,
      execute: ({
        resendAfterSocketLoss,
        ...input
      }: EnvironmentRpcInput<typeof WS_METHODS.sideChatSend> & {
        readonly resendAfterSocketLoss?: boolean;
      }) => {
        const attempt = requestGuarded(WS_METHODS.sideChatSend, input);
        return resendAfterSocketLoss && input.messageId
          ? sendWithSocketRecovery(attempt)
          : withSendTimeout(attempt);
      },
    }),
    closeSideChat: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:side-chat:close",
      tag: WS_METHODS.sideChatClose,
    }),
    sideChatState: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: EnvironmentRpcInput<typeof WS_METHODS.sideChatSubscribe>;
    }) => sideChatState({ ...target, input: { ...target.input, acceptTextPatches: true } }),
    /** A thread's MCP servers and skills; `enabled` reads its overrides as of the last fetch. */
    agentMcpServers: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:agent-mcp-servers",
      tag: WS_METHODS.toolsAgentMcpServers,
    }),
    /** Starts one saved MCP server once and says whether it works. */
    checkMcpServer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:check-mcp-server",
      tag: WS_METHODS.toolsCheckMcpServer,
      execute: ({
        signal,
        ...input
      }: EnvironmentRpcInput<typeof WS_METHODS.toolsCheckMcpServer> & {
        readonly signal: AbortSignal;
      }) => whileOpen(requestGuarded(WS_METHODS.toolsCheckMcpServer, input), signal),
    }),
    toolsList: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:tools-list",
      tag: WS_METHODS.toolsList,
      refreshTrigger: ({ environmentId }) => toolsListInputs(environmentId),
    }),
    providerAuthState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:provider:auth-state",
      tag: WS_METHODS.providerAuthSubscribe,
      idleTtlMs: 0,
    }),
    startProviderAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-start",
      tag: WS_METHODS.providerAuthStart,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
      },
    }),
    respondProviderAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-respond",
      tag: WS_METHODS.providerAuthRespond,
    }),
    completeProviderAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-complete",
      tag: WS_METHODS.providerAuthComplete,
    }),
    chatGptReconnectProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:chatgpt:reconnect-profile",
      tag: WS_METHODS.chatGptReconnectProfile,
    }),
    chatGptImportProfile: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:chatgpt:import-profile",
      tag: WS_METHODS.chatGptImportProfile,
    }),
    chatGptHandoffState: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:chatgpt:handoff",
      sensitiveInput: true,
      // OAuth must not be replayed when the connection recovers.
      subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.chatGptHandoffSubscribe>) =>
        runStream(WS_METHODS.chatGptHandoffSubscribe, input),
      idleTtlMs: 0,
    }),
    codexAuthCallbackState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:codex:auth-callback",
      tag: WS_METHODS.codexAuthCallbackSubscribe,
      idleTtlMs: 0,
    }),
    cancelProviderAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-cancel",
      tag: WS_METHODS.providerAuthCancel,
    }),
    logoutProviderAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:auth-logout",
      tag: WS_METHODS.providerAuthLogout,
    }),
    providerInstallState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:provider:install-state",
      tag: WS_METHODS.providerInstallSubscribe,
      idleTtlMs: 0,
    }),
    startProviderInstall: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:install-start",
      tag: WS_METHODS.providerInstallStart,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
      },
    }),
    cancelProviderInstall: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:install-cancel",
      tag: WS_METHODS.providerInstallCancel,
    }),
    removeProviderInstallation: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:provider:install-remove",
      tag: WS_METHODS.providerInstallRemove,
    }),
    traceDiagnostics: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:trace-diagnostics",
      tag: WS_METHODS.serverGetTraceDiagnostics,
    }),
    processDiagnostics: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:process-diagnostics",
      tag: WS_METHODS.serverGetProcessDiagnostics,
    }),
    hostResources: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:host-resources",
      idleTtlMs: 0,
      staleTimeMs: 5_000,
      execute: (input: EnvironmentRpcInput<typeof WS_METHODS.serverGetHostResources>) =>
        request(WS_METHODS.serverGetHostResources, input).pipe(Effect.timeout("5 seconds")),
    }),
    processResourceHistory: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:process-resource-history",
      tag: WS_METHODS.serverGetProcessResourceHistory,
    }),
    scheduledTaskRuns: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:scheduled-task:runs",
      tag: WS_METHODS.scheduledTasksListRuns,
      staleTimeMs: 0,
      // A dispatch changes the live list. How the agent's run ended does not, so look again.
      refreshTrigger: ({ environmentId }) => scheduledTasksLive({ environmentId, input: {} }),
      refreshIntervalMs: SCHEDULED_TASK_HISTORY_REFRESH_MS,
    }),
    scheduledTaskWebhookPreview: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:scheduled-task:webhook-preview",
      tag: WS_METHODS.scheduledTasksPreviewWebhook,
      idleTtlMs: 0,
      staleTimeMs: 0,
    }),
    scheduledTaskWebhookDeliveries: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:scheduled-task:webhook-deliveries",
      tag: WS_METHODS.scheduledTasksListWebhookDeliveries,
      refreshTrigger: ({ environmentId }) => scheduledTasksLive({ environmentId, input: {} }),
      refreshIntervalMs: SCHEDULED_TASK_HISTORY_REFRESH_MS,
    }),
    scheduledTaskWebhookDelivery: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:scheduled-task:webhook-delivery",
      tag: WS_METHODS.scheduledTasksGetWebhookDelivery,
    }),
    scheduledTasksLive,
    threadCatchUp: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:thread-catch-up",
      tag: ORCHESTRATION_V2_WS_METHODS.getThreadCatchUp,
      staleTimeMs: 5 * 60_000,
      revalidateOnReconnect: "stale",
    }),
    usageContributors: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:usage-contributors",
      idleTtlMs: 0,
      refreshIntervalMs: 60_000,
      execute: (input: EnvironmentRpcInput<typeof WS_METHODS.serverGetUsageContributors>) =>
        Effect.flatMap(AtomRegistry.AtomRegistry, (registry) =>
          requestGuarded(WS_METHODS.serverGetUsageContributors, input).pipe(
            provideRpcPermissions(runtime, registry),
          ),
        ),
    }),
    wrapped: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:wrapped",
      staleTimeMs: 5 * 60_000,
      revalidateOnRemount: true,
      revalidateOnReconnect: "stale",
      execute: (input: EnvironmentRpcInput<typeof WS_METHODS.wrappedRead>) =>
        Effect.flatMap(AtomRegistry.AtomRegistry, (registry) =>
          requestGuarded(WS_METHODS.wrappedRead, input).pipe(
            provideRpcPermissions(runtime, registry),
          ),
        ),
    }),
    // A cold transcript scan is measured in seconds, so keep the result around
    // long enough that switching windows or re-rendering does not rescan.
    // Slow sources answer from cache first: that summary stays on screen, with
    // the query waiting, until one `awaitRefresh` request replaces it. Once a
    // client has a value, skip the round trip to get another provisional one.
    threadUsage: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:thread-usage",
      tag: WS_METHODS.serverGetThreadUsage,
      staleTimeMs: 60_000,
      revalidateOnRemount: true,
      revalidateOnReconnect: "stale",
      // Matches how long the server keeps one corpus: asking sooner only repeats it.
      refreshIntervalMs: 180_000,
      refreshTrigger: ({ environmentId }) => usageScanSettingsAtom(environmentId),
      execute: (input, emit, previous) =>
        (Option.isSome(previous)
          ? Effect.succeed({ ...previous.value, refreshing: true as const })
          : request(WS_METHODS.serverGetThreadUsage, input)
        ).pipe(
          Effect.flatMap((usage) => {
            const { refreshing, ...cached } = usage;
            return refreshing === true
              ? emit(usage).pipe(
                  Effect.andThen(
                    request(WS_METHODS.serverGetThreadUsage, { ...input, awaitRefresh: true }),
                  ),
                  // The cached numbers stay, but nothing is updating them any more.
                  Effect.catch((error) =>
                    Effect.logWarning("Could not refresh chat usage.").pipe(
                      Effect.annotateLogs({ ...safeErrorLogAttributes(error) }),
                      Effect.as(cached),
                    ),
                  ),
                )
              : Effect.succeed(usage);
          }),
        ),
    }),
    /** Settings > Agents' token cost line; the server caches request sizes for an hour. */
    agentTokenCost: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:agent-token-cost",
      tag: WS_METHODS.serverGetAgentTokenCost,
      staleTimeMs: 10 * 60_000,
      revalidateOnReconnect: "stale",
      refreshTrigger: ({ environmentId }) => agentTokenCostSettingsAtom(environmentId),
    }),
    overviewSummary: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:overview-summary",
      tag: WS_METHODS.overviewGetSummary,
    }),
    /** Overview's "Needs you" list; the view refreshes it when its chats' waiting state changes. */
    needsYou: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:needs-you",
      tag: WS_METHODS.overviewNeedsYou,
      // Board questions and dead monitors change no chat row; look again now and then.
      refreshIntervalMs: 30_000,
      idleTtlMs: 0,
    }),
    usageSummary: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:usage-summary",
      tag: WS_METHODS.serverGetUsageSummary,
      staleTimeMs: 60_000,
      revalidateOnRemount: true,
      revalidateOnReconnect: "stale",
      refreshTrigger: ({ environmentId }) => usageScanSettingsAtom(environmentId),
      execute: (input, emit, previous) =>
        (Option.isSome(previous)
          ? Effect.succeed(previous.value)
          : request(WS_METHODS.serverGetUsageSummary, input)
        ).pipe(
          Effect.flatMap((summary) =>
            Option.isSome(previous) || summary.sources.some((source) => source.refreshing === true)
              ? emit(summary).pipe(
                  Effect.andThen(
                    request(WS_METHODS.serverGetUsageSummary, { ...input, awaitRefresh: true }),
                  ),
                  // The cached summary is still the best data, and a failure
                  // would read as the environment not reporting usage at all.
                  Effect.catch((error) =>
                    Effect.logWarning("Could not refresh slow usage sources.").pipe(
                      Effect.annotateLogs({ ...safeErrorLogAttributes(error) }),
                      Effect.as(summary),
                    ),
                  ),
                )
              : Effect.succeed(summary),
          ),
        ),
    }),
    resourceTelemetry: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:resource-telemetry",
      tag: WS_METHODS.subscribeResourceTelemetry,
      idleTtlMs: 0,
    }),
    resourceTelemetryHistory: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:resource-telemetry-history",
      tag: WS_METHODS.serverGetResourceTelemetryHistory,
      staleTimeMs: 5_000,
    }),
    searchAcpRegistry: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:server:acp-registry:search",
      tag: WS_METHODS.serverSearchAcpRegistry,
      // Each submitted search asks the server again and drops an abandoned query
      // immediately. The server reuses a Registry index fetched in the last five
      // minutes; prepare still fetches the latest.
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    configProjection,
    welcome,
    legacyThreadMigration,
    consumeResetCredit: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:consume-reset-credit",
      tag: WS_METHODS.providerConsumeResetCredit,
      concurrency: {
        mode: "singleFlight",
        // Both ids are free-form strings; a delimiter could collide.
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
      },
    }),
    refreshProviders: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:refresh-providers",
      tag: WS_METHODS.serverRefreshProviders,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([
            environmentId,
            input.instanceId ?? null,
            input.cwd ?? null,
            input.fresh ?? false,
            input.refreshModels ?? false,
            input.catalogOnly ?? false,
            input.limitsOnly ?? false,
            input.clearOutOfCredit ?? false,
            input.omitProviders ?? false,
            input.workspaceSnapshotOnly ?? false,
          ]),
      },
    }),
    updateProvider: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:update-provider",
      tag: WS_METHODS.serverUpdateProvider,
      scheduler: providerUpdateScheduler,
      concurrency: configConcurrency,
    }),
    updateServer,
    upsertKeybinding: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:upsert-keybinding",
      tag: WS_METHODS.serverUpsertKeybinding,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    removeKeybinding: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:remove-keybinding",
      tag: WS_METHODS.serverRemoveKeybinding,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    updateSettings,
    replaceProviderCredential: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:replace-provider-credential",
      tag: WS_METHODS.serverReplaceProviderCredential,
    }),
    // Provider-instance mutations share the settings command and its
    // environment-serial scheduler. The named boundary keeps clients on the
    // atomic map-entry payload instead of rebuilding a stale whole map.
    mutateProviderInstance: updateSettings,
    prepareAcpRegistryAgent: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:prepare",
      tag: WS_METHODS.serverPrepareAcpRegistryAgent,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.agentId}`,
      },
    }),
    uninstallAcpRegistryManagedBinary: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:uninstall-managed-binary",
      tag: WS_METHODS.serverUninstallAcpRegistryManagedBinary,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.agentId}`,
      },
    }),
    acceptAcpRegistryUrlAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:accept-url-auth",
      tag: WS_METHODS.serverAcceptAcpRegistryUrlAuth,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.elicitationId}`,
      },
    }),
    listAcpRegistrySessions: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:list-sessions",
      tag: WS_METHODS.serverListAcpRegistrySessions,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}:${input.cursor ?? "first"}`,
      },
    }),
    importAcpRegistrySession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:import-session",
      tag: WS_METHODS.serverImportAcpRegistrySession,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}:${input.sessionId}`,
      },
    }),
    deleteAcpRegistrySession: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:delete-session",
      tag: WS_METHODS.serverDeleteAcpRegistrySession,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}:${input.sessionId}`,
      },
    }),
    listAcpRegistryProviders: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:list-providers",
      tag: WS_METHODS.serverListAcpRegistryProviders,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}`,
      },
    }),
    setAcpRegistryProvider: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:set-provider",
      tag: WS_METHODS.serverSetAcpRegistryProvider,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}:${input.providerId}`,
      },
    }),
    disableAcpRegistryProvider: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:disable-provider",
      tag: WS_METHODS.serverDisableAcpRegistryProvider,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          `${environmentId}:${input.instanceId}:${input.projectId}:${input.providerId}`,
      },
    }),
    logoutAcpRegistry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:acp-registry:logout",
      tag: WS_METHODS.serverLogoutAcpRegistry,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.instanceId}`,
      },
    }),
    signalProcess: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:signal-process",
      tag: WS_METHODS.serverSignalProcess,
    }),
    upsertScheduledTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scheduled-task:upsert",
      tag: WS_METHODS.scheduledTasksUpsert,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    setScheduledTaskEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scheduled-task:set-enabled",
      tag: WS_METHODS.scheduledTasksSetEnabled,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    deleteScheduledTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scheduled-task:delete",
      tag: WS_METHODS.scheduledTasksDelete,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    // Deliberately not on the config lane: run-now blocks until the run is
    // dispatched, and a slow run must not stall settings/keybinding/provider
    // mutations (or other scheduled-task edits) queued behind it.
    runScheduledTaskNow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scheduled-task:run-now",
      tag: WS_METHODS.scheduledTasksRunNow,
    }),
    rotateScheduledTaskWebhookToken: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:scheduled-task:rotate-webhook-token",
      tag: WS_METHODS.scheduledTasksRotateWebhookToken,
      scheduler: configScheduler,
      concurrency: configConcurrency,
    }),
    apiKeys: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:api-keys",
      idleTtlMs: 0,
      refreshIntervalMs: 60_000,
      execute: (_input: { readonly action: "list" }) =>
        Effect.flatMap(AtomRegistry.AtomRegistry, (registry) =>
          requestGuarded(WS_METHODS.apiKeysManage, { action: "list" }).pipe(
            provideRpcPermissions(runtime, registry),
          ),
        ),
    }),
    saveApiKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:api-keys:save",
      tag: WS_METHODS.apiKeysManage,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([
            environmentId,
            input.action === "save"
              ? input.name
              : input.action === "revoke-project"
                ? input.approvalId
                : null,
          ]),
      },
    }),
    connectApiKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:api-keys:connection",
      tag: WS_METHODS.apiKeysManage,
    }),
    updateApiKeyExpiry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:api-keys:update-expiry",
      tag: WS_METHODS.apiKeysManage,
    }),
    deleteApiKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:api-keys:delete",
      tag: WS_METHODS.apiKeysManage,
    }),
    e2eDevices: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:e2e-devices",
      idleTtlMs: 0,
      refreshIntervalMs: 60_000,
      execute: (_input: Record<string, never>) =>
        Effect.flatMap(AtomRegistry.AtomRegistry, (registry) =>
          requestGuarded(WS_METHODS.e2eDevicesList, {}).pipe(
            provideRpcPermissions(runtime, registry),
          ),
        ),
    }),
    removeE2eDevice: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:e2e-devices:remove",
      tag: WS_METHODS.e2eDevicesRemove,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.id]),
      },
    }),
    ownerPhones: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:owner-phones",
      idleTtlMs: 0,
      refreshIntervalMs: 15_000,
      execute: (_input: Record<string, never>) =>
        Effect.flatMap(AtomRegistry.AtomRegistry, (registry) =>
          requestGuarded(WS_METHODS.ownerPhonesList, {}).pipe(
            provideRpcPermissions(runtime, registry),
          ),
        ),
    }),
    removeOwnerPhone: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:owner-phones:remove",
      tag: WS_METHODS.ownerPhonesRemove,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.id]),
      },
    }),
    startOwnerPhonePairing: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:owner-phones:start-pairing",
      tag: WS_METHODS.ownerPhonesStartPairing,
    }),
    claimOwnerPhone: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:owner-phones:claim",
      tag: WS_METHODS.ownerPhonesClaim,
    }),
    encryptedOnly: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:owner-phones:encrypted-only",
      idleTtlMs: 0,
      refreshIntervalMs: 15_000,
      execute: (_input: Record<string, never>) =>
        Effect.flatMap(AtomRegistry.AtomRegistry, (registry) =>
          requestGuarded(WS_METHODS.ownerPhonesEncryptedOnlyGet, {}).pipe(
            provideRpcPermissions(runtime, registry),
          ),
        ),
    }),
    setEncryptedOnly: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:owner-phones:set-encrypted-only",
      tag: WS_METHODS.ownerPhonesEncryptedOnlySet,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId }) => environmentId,
      },
    }),
    // Off the config lane: answering a card must not queue behind settings
    // edits. One answer per card at a time.
    answerSecretRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:secrets:answer-request",
      tag: WS_METHODS.secretsAnswerRequest,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.turnItemId]),
      },
    }),
    refreshUsageRates: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:refresh-usage-rates",
      tag: WS_METHODS.serverRefreshUsageRates,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId }) => environmentId,
      },
    }),
    recordAutoModelFeedback: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:auto-model-feedback",
      tag: WS_METHODS.serverRecordAutoModelFeedback,
    }),
    /** Call when a new chat is on Auto, so the router has loaded by the time it is sent. */
    prepareAutoModel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:prepare-auto-model",
      tag: WS_METHODS.serverPrepareAutoModel,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    autoModelReport: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:auto-model-report",
      execute: (input: EnvironmentRpcInput<typeof WS_METHODS.serverGetAutoModelReport>) =>
        Effect.flatMap(AtomRegistry.AtomRegistry, (registry) =>
          requestGuarded(WS_METHODS.serverGetAutoModelReport, input).pipe(
            provideRpcPermissions(runtime, registry),
          ),
        ),
    }),
    decideAutoModelTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:auto-model-decision",
      tag: WS_METHODS.serverDecideAutoModelTask,
    }),
    getBenchmarkFeed: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:benchmark-feed",
      tag: WS_METHODS.serverGetBenchmarkFeed,
    }),
    getComposerPersonalWords: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:composer-personal-words",
      tag: WS_METHODS.composerPersonalWords,
    }),
    getXPostPreview: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:x-post-preview",
      tag: WS_METHODS.serverGetXPostPreview,
    }),
    checkOtlpEndpoint: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:check-otlp-endpoint",
      tag: WS_METHODS.serverCheckOtlpEndpoint,
    }),
    retryResourceTelemetry: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:retry-resource-telemetry",
      tag: WS_METHODS.serverRetryResourceTelemetry,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId }) => environmentId,
      },
    }),
  };
}
