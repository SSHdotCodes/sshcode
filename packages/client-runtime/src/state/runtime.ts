import type { QueryPersistence } from "./queryPersistence.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import { followStreamInEnvironment } from "./environmentStreams.ts";
import { afterDelay } from "./afterDelay.ts";
export { runStreamInEnvironment, followStreamInEnvironment } from "./environmentStreams.ts";
import {
  type ClientGuardedRpcTag,
  EnvironmentId,
  type EnvironmentId as EnvironmentIdType,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type { ConnectionAttemptError, SupervisorConnectionState } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import { CONNECTION_DROPPED_MESSAGE, plainFailure } from "../errors/plainFailure.ts";
import {
  type EnvironmentRpcInput,
  type EnvironmentRpcSuccess,
  type EnvironmentRpcFailure,
  type EnvironmentRpcStreamFailure,
  type EnvironmentRpcStreamValue,
  type EnvironmentSubscriptionRpcTag,
  type EnvironmentUnaryRpcTag,
  EnvironmentRpcUnavailableError,
  request,
  requestGuarded,
  RpcPermissionGuard,
  subscribe,
} from "../rpc/client.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import type * as RpcSession from "../rpc/session.ts";

const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);

// A replaced session will rerun the query; keep it pending until then.
const pendingOnceSessionReplaced =
  (session: RpcSession.RpcSession) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchIf(isEnvironmentRpcUnavailable, (error) =>
        EnvironmentSupervisor.EnvironmentSupervisor.pipe(
          Effect.flatMap((supervisor) => SubscriptionRef.get(supervisor.session)),
          Effect.flatMap((current) =>
            Option.isSome(current) && current.value === session ? Effect.fail(error) : Effect.never,
          ),
        ),
      ),
    );

interface EnvironmentAtomOptions<Input, A, E, R> {
  readonly label: string;
  readonly execute: (input: Input) => Effect.Effect<A, E, R>;
  readonly scheduler?: AtomCommandScheduler;
  readonly concurrency?: AtomCommandConcurrency<{
    readonly environmentId: EnvironmentIdType;
    readonly input: Input;
  }>;
}

interface EnvironmentCommandAtomOptions<Input, A, E, R> extends Omit<
  EnvironmentAtomOptions<Input, A, E, R>,
  "execute"
> {
  readonly execute: (
    input: Input,
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentIdType,
  ) => Effect.Effect<A, E, R>;
}

interface EnvironmentQueryAtomOptions<Input, A, E, R> extends Omit<
  EnvironmentAtomOptions<Input, A, E, R>,
  "execute"
> {
  /**
   * `emit` shows a provisional value while the query keeps waiting. The settled
   * result replaces it, so catch failures that should keep it on screen.
   * `previous` is the value already shown for this computer and input, if any.
   */
  readonly execute: (
    input: Input,
    emit: (value: A) => Effect.Effect<void>,
    previous: Option.Option<NoInfer<A>>,
  ) => Effect.Effect<A, E, R>;
  readonly persistence?: QueryPersistence<A>;
  readonly staleTimeMs?: number;
  readonly revalidateOnMount?: boolean;
  /** Release the SWR view when its last reader leaves while retaining its cached response. */
  readonly revalidateOnRemount?: boolean;
  /**
   * Whether a settled successful query re-executes when the environment reconnects.
   * - `"always"` (default): re-execute on every reconnect.
   * - `"stale"`: reuse a settled success within `staleTimeMs`, scheduling a refresh when it
   *   expires while mounted.
   * - `"never"`: reuse a settled success across reconnects (use when another key like
   *   `shell.generation` owns invalidation).
   * Explicit refreshes, failed reads, and interrupted in-flight fetches always execute.
   */
  readonly revalidateOnReconnect?:
    | "always"
    | "stale"
    | "never"
    | ((target: {
        readonly environmentId: EnvironmentIdType;
        readonly registry: AtomRegistry.AtomRegistry;
      }) => "always" | "stale" | "never");
  readonly idleTtlMs?: number;
  /** How old a shown value may get. While the window is hidden, the next read waits until it shows. */
  readonly refreshIntervalMs?: number;
  /** For a value that must still work the moment the window is shown, such as a link that expires. */
  readonly refreshWhileHidden?: boolean;
  readonly refreshTrigger?: (target: {
    readonly environmentId: EnvironmentIdType;
    readonly input: Input;
  }) => Atom.Atom<unknown> | undefined;
  /** A value that can no longer change. It stops the interval and `refreshTrigger` re-reads. */
  readonly isFinal?: (value: A) => boolean;
}

interface EnvironmentSubscriptionAtomOptions<Input, A, E, R> {
  readonly sensitiveInput?: boolean;
  readonly label: string;
  /** `showFailure` puts a failure on screen while the stream lives on for the next connection. */
  readonly subscribe: (
    input: Input,
    showFailure: (cause: Cause.Cause<NoInfer<E>>) => Effect.Effect<void>,
  ) => Stream.Stream<A, E, R>;
  readonly completeWhen?: (value: A) => boolean;
  readonly idleTtlMs?: number;
}

export type SettledAsyncResult<A, E> = AsyncResult.Success<A, E> | AsyncResult.Failure<A, E>;

export type AtomCommandResult<A, E> = SettledAsyncResult<A, E>;

export type AtomCommandSuccess<R> = R extends AtomCommandResult<infer A, infer _E> ? A : never;

export type AtomCommandFailure<R> = R extends AtomCommandResult<infer _A, infer E> ? E : never;

export interface AtomCommandOptions {
  readonly label?: string;
  readonly reportFailure?: boolean;
  readonly reportDefect?: boolean;
}

export interface AtomCommandReporter {
  readonly warn: (message: string, cause: Cause.Cause<unknown>) => void;
  readonly error: (message: string, cause: Cause.Cause<unknown>) => void;
}

export interface AtomCommand<W, A, E> {
  readonly label: string;
  readonly run: (registry: AtomRegistry.AtomRegistry, input: W) => Promise<AtomCommandResult<A, E>>;
}

export type AtomCommandConcurrency<W> =
  /** Every invocation runs independently. */
  | { readonly mode: "parallel" }
  | {
      /**
       * `serial` preserves every invocation in FIFO order, `singleFlight` shares an active
       * invocation, and `latest` coalesces queued invocations to the newest input.
       */
      readonly mode: "serial" | "singleFlight" | "latest";
      readonly key: (input: W) => string;
    };

interface AtomCommandSchedulerState {
  readonly serial: Map<string, Promise<unknown>>;
  readonly singleFlight: Map<string, Promise<unknown>>;
  readonly latest: Map<string, AtomCommandLatestLane>;
}

interface AtomCommandLatestBatch {
  execute: () => Promise<AtomCommandResult<unknown, unknown>>;
  readonly resolve: Array<(result: AtomCommandResult<unknown, unknown>) => void>;
}

interface AtomCommandLatestLane {
  running: boolean;
  pending: AtomCommandLatestBatch | undefined;
}

export interface AtomCommandScheduler {
  readonly schedule: <W, A, E>(
    registry: AtomRegistry.AtomRegistry,
    concurrency: AtomCommandConcurrency<W>,
    input: W,
    execute: () => Promise<AtomCommandResult<A, E>>,
  ) => Promise<AtomCommandResult<A, E>>;
}

export async function settleAtomCommandResult<A, E>(
  execute: () => Promise<AtomCommandResult<A, E>>,
): Promise<AtomCommandResult<A, E>> {
  try {
    return await execute();
  } catch (defect) {
    return AsyncResult.failure(Cause.die(defect));
  }
}

const atomsWhileHidden = new WeakMap<Atom.Atom<any>, Atom.Atom<any>>();

/**
 * Names the atom that a view which stays mounted off the screen holds instead of `atom`: one
 * that keeps the same value, but asks its server for no work that only matters on screen.
 */
export function setAtomWhileHidden<A extends Atom.Atom<unknown>>(
  atom: A,
  whileHidden: Atom.Atom<unknown>,
): A {
  atomsWhileHidden.set(atom, whileHidden);
  return atom;
}

/** The atom to hold instead of `atom` while its view is hidden; often `atom` itself. */
export const atomWhileHidden = <A>(atom: Atom.Atom<A>): Atom.Atom<unknown> =>
  atomsWhileHidden.get(atom) ?? atom;

export function createAtomCommandScheduler(): AtomCommandScheduler {
  const registryStates = new WeakMap<AtomRegistry.AtomRegistry, AtomCommandSchedulerState>();

  const stateFor = (registry: AtomRegistry.AtomRegistry): AtomCommandSchedulerState => {
    const existing = registryStates.get(registry);
    if (existing !== undefined) {
      return existing;
    }
    const state: AtomCommandSchedulerState = {
      serial: new Map(),
      singleFlight: new Map(),
      latest: new Map(),
    };
    registryStates.set(registry, state);
    return state;
  };

  return {
    schedule: <W, A, E>(
      registry: AtomRegistry.AtomRegistry,
      concurrency: AtomCommandConcurrency<W>,
      input: W,
      execute: () => Promise<AtomCommandResult<A, E>>,
    ): Promise<AtomCommandResult<A, E>> => {
      if (concurrency.mode === "parallel") {
        return execute();
      }

      const key = concurrency.key(input);
      const state = stateFor(registry);
      if (concurrency.mode === "singleFlight") {
        const existing = state.singleFlight.get(key) as
          | Promise<AtomCommandResult<A, E>>
          | undefined;
        if (existing !== undefined) {
          return existing;
        }
        const current = execute();
        state.singleFlight.set(key, current);
        void current.then(
          () => {
            if (state.singleFlight.get(key) === current) {
              state.singleFlight.delete(key);
            }
          },
          () => {
            if (state.singleFlight.get(key) === current) {
              state.singleFlight.delete(key);
            }
          },
        );
        return current;
      }

      if (concurrency.mode === "serial") {
        const previous = state.serial.get(key);
        const current = previous === undefined ? execute() : previous.then(execute, execute);
        state.serial.set(key, current);
        void current.then(
          () => {
            if (state.serial.get(key) === current) {
              state.serial.delete(key);
            }
          },
          () => {
            if (state.serial.get(key) === current) {
              state.serial.delete(key);
            }
          },
        );
        return current;
      }

      let lane = state.latest.get(key);
      if (lane === undefined) {
        lane = { running: false, pending: undefined };
        state.latest.set(key, lane);
      }
      const activeLane = lane;

      const result = new Promise<AtomCommandResult<A, E>>((resolve) => {
        if (activeLane.pending === undefined) {
          activeLane.pending = {
            execute: execute as () => Promise<AtomCommandResult<unknown, unknown>>,
            resolve: [resolve as (result: AtomCommandResult<unknown, unknown>) => void],
          };
          return;
        }
        activeLane.pending.execute = execute as () => Promise<AtomCommandResult<unknown, unknown>>;
        activeLane.pending.resolve.push(
          resolve as (result: AtomCommandResult<unknown, unknown>) => void,
        );
      });

      if (!activeLane.running) {
        activeLane.running = true;
        void (async () => {
          while (activeLane.pending !== undefined) {
            const batch = activeLane.pending;
            activeLane.pending = undefined;
            let batchResult: AtomCommandResult<unknown, unknown>;
            try {
              batchResult = await batch.execute();
            } catch (defect) {
              batchResult = AsyncResult.failure(Cause.die(defect));
            }
            for (const resolve of batch.resolve) {
              resolve(batchResult);
            }
          }
          activeLane.running = false;
          if (state.latest.get(key) === activeLane) {
            state.latest.delete(key);
          }
        })();
      }

      return result;
    },
  };
}

/** Runs one effect inside an existing command scheduler lane. */
export function scheduleAtomCommandEffect<W, A, E, R>(
  registry: AtomRegistry.AtomRegistry,
  scheduler: AtomCommandScheduler,
  concurrency: AtomCommandConcurrency<W>,
  input: W,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.gen(function* () {
    const context = yield* Effect.context<R>();
    const result = yield* Effect.promise((signal) =>
      scheduler.schedule<W, A, E>(registry, concurrency, input, async () => {
        const exit = await Effect.runPromiseExitWith(context)(effect, { signal });
        return Exit.isSuccess(exit)
          ? AsyncResult.success(exit.value)
          : AsyncResult.failure(exit.cause);
      }),
    );
    return result._tag === "Success" ? result.value : yield* Effect.failCause(result.cause);
  });
}

export async function runAtomCommand<W, A, E>(
  registry: AtomRegistry.AtomRegistry,
  command: AtomCommand<W, A, E>,
  input: W,
  options: AtomCommandOptions = {},
  reporter: AtomCommandReporter = console,
): Promise<AtomCommandResult<A, E>> {
  const result = await settleAtomCommandResult(() => command.run(registry, input));
  reportAtomCommandResult(result, { ...options, label: options.label ?? command.label }, reporter);
  return result;
}

export function mapAtomCommandResult<A, E, B>(
  result: AtomCommandResult<A, E>,
  map: (value: A) => B,
): AtomCommandResult<B, E> {
  return result._tag === "Success"
    ? AsyncResult.success(map(result.value))
    : AsyncResult.failure(result.cause);
}

export function isAtomCommandInterrupted(result: AtomCommandResult<unknown, unknown>): boolean {
  return result._tag === "Failure" && Cause.hasInterruptsOnly(result.cause);
}

export function squashAtomCommandFailure(result: {
  readonly cause: Cause.Cause<unknown>;
}): unknown {
  return plainFailure(Cause.squash(result.cause));
}

export async function settleAsyncResult<A, E>(
  execute: () => Promise<Exit.Exit<A, E>>,
): Promise<SettledAsyncResult<A, E>> {
  try {
    return AsyncResult.fromExit(await execute());
  } catch (defect) {
    return AsyncResult.failure(Cause.die(defect));
  }
}

export async function executeAtomCommand<A, E>(
  execute: () => Promise<Exit.Exit<A, E>>,
  options: AtomCommandOptions = {},
  reporter: AtomCommandReporter = console,
): Promise<AtomCommandResult<A, E>> {
  const result = await settleAsyncResult(execute);
  reportAtomCommandResult(result, options, reporter);
  return result;
}

export interface AtomQueryOptions extends AtomCommandOptions {
  /**
   * Force a fresh execution instead of accepting a value the atom already
   * holds (e.g. an SWR-cached result within its stale window). Used by
   * verification flows where a cached failure must not satisfy a retry.
   */
  readonly refresh?: boolean;
  /** Interrupt the query wait when its caller no longer wants the result. */
  readonly signal?: AbortSignal;
}

export async function executeAtomQuery<A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  options: AtomQueryOptions = {},
  reporter: AtomCommandReporter = console,
): Promise<AtomCommandResult<A, E>> {
  const query = Effect.scoped(
    Effect.gen(function* () {
      yield* AtomRegistry.mount(registry, atom);
      if (options.refresh) {
        yield* Effect.sync(() => {
          // Only a settled value can be a leftover from an earlier read; a
          // computation that mounting just started is already fresh.
          const current = registry.get(atom);
          if (current._tag !== "Initial" && !current.waiting) {
            registry.refresh(atom);
          }
        });
      }
      return yield* AtomRegistry.getResult(registry, atom, {
        suspendOnWaiting: true,
      });
    }),
  );
  return executeAtomCommand(
    () => Effect.runPromiseExit(query, { signal: options.signal }),
    options,
    reporter,
  );
}

export function createRuntimeCommand<R, ER, W, A, E>(
  runtime: Atom.AtomRuntime<R, ER>,
  options: {
    readonly label: string;
    readonly execute: (input: W, registry: AtomRegistry.AtomRegistry) => Effect.Effect<A, E, R>;
    readonly scheduler?: AtomCommandScheduler;
    readonly concurrency?: AtomCommandConcurrency<W>;
  },
): AtomCommand<W, A, E | ER> {
  const scheduler = options.scheduler ?? createAtomCommandScheduler();
  const concurrency = options.concurrency ?? { mode: "parallel" as const };
  return {
    label: options.label,
    run: (registry, input) =>
      settleAtomCommandResult(() =>
        scheduler.schedule(registry, concurrency, input, () => {
          const atom = runtime
            .atom(options.execute(input, registry))
            .pipe(Atom.withLabel(options.label));
          return executeAtomQuery(registry, atom, { reportDefect: false, reportFailure: false });
        }),
      ),
  };
}

// DevTools keeps logged objects alive. A cause's lazy stack frames can reach the
// command's registry and all the subscriptions of a chat that has since closed.
function commandErrorText(cause: Cause.Cause<unknown>) {
  try {
    return Cause.pretty(cause);
  } catch {
    // Even a defect with a broken stack getter must reach the caller.
    return "Could not format the error.";
  }
}

export function reportAtomCommandResult(
  result: AtomCommandResult<unknown, unknown>,
  options: AtomCommandOptions = {},
  reporter: AtomCommandReporter = console,
): void {
  if (AsyncResult.isSuccess(result) || Cause.hasInterruptsOnly(result.cause)) {
    return;
  }

  const defect = Cause.hasDies(result.cause);
  if (defect ? options.reportDefect === false : options.reportFailure === false) return;

  const level = defect ? "error" : "warn";
  const message = `[atom-command] ${options.label ?? "atom command"} ${defect ? "defected" : "failed"}`;
  if (reporter === console) console[level](message, commandErrorText(result.cause));
  else reporter[level](message, result.cause);
}

export async function settlePromise<A>(
  execute: () => Promise<A>,
): Promise<AtomCommandResult<A, never>> {
  try {
    return AsyncResult.success(await execute());
  } catch (defect) {
    return AsyncResult.failure(Cause.die(defect));
  }
}

export function environmentRpcKey<Input>(target: {
  readonly environmentId: EnvironmentIdType;
  readonly input: Input;
}): string {
  return JSON.stringify([target.environmentId, target.input]);
}

function parseEnvironmentRpcKey<Input>(key: string): {
  readonly environmentId: EnvironmentIdType;
  readonly input: Input;
} {
  const decoded = JSON.parse(key) as [EnvironmentIdType, Input];
  return {
    environmentId: EnvironmentId.make(decoded[0]),
    input: decoded[1],
  };
}

function runInEnvironment<A, E, R>(
  environmentId: EnvironmentIdType,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<
  A,
  E | EnvironmentRegistry.EnvironmentNotRegisteredError,
  EnvironmentRegistry.EnvironmentRegistry | Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
> {
  return EnvironmentRegistry.EnvironmentRegistry.pipe(
    Effect.flatMap((registry) => registry.run(environmentId, effect)),
  );
}

/**
 * Refreshes a query when `signal` changes, but only while something reads it.
 * `Atom.makeRefreshOnSignal` subscribes to the signal, so a query that outlives its view on an
 * idle TTL still re-runs on every change. Reading the signal as a dependency instead lets the
 * registry re-run a mounted query right away and only mark an idle one stale, which then
 * refreshes on its next read. A change starts a running read over once; further ones wait for
 * its answer and then read again, so changes that come faster than answers still show some.
 *
 * A feed counts by what it holds. Its first item and the one after a reconnect often only repeat
 * what the running read sees anyway, and must not start it over.
 */
const refreshOnSignalWhileRead =
  <V extends AsyncResult.AsyncResult<unknown, unknown>>(
    signal: Atom.Atom<unknown>,
    isFinal: (value: V) => boolean,
  ) =>
  <A extends V>(self: Atom.Atom<A>): Atom.Atom<A> => {
    // What each registry's data was read under. Held outside the node because the registry can
    // sweep this node while `self` keeps the data, and the rebuilt node must still see a change
    // it missed.
    const reads = new WeakMap<
      AtomRegistry.AtomRegistry,
      { under: Option.Option<unknown>; startedOver: boolean; owed: boolean }
    >();
    return Atom.transform(
      self,
      (get) => {
        const source = get(signal);
        const under = AsyncResult.isAsyncResult(source)
          ? AsyncResult.value(source)
          : Option.some(source);
        const read = reads.get(get.registry) ?? { under, startedOver: false, owed: false };
        reads.set(get.registry, read);
        const refreshIf = (changed: boolean, value: A) => {
          if (!value.waiting) read.startedOver = false;
          const due = changed && !isFinal(value);
          read.owed = due && read.startedOver;
          if (!due || read.owed) return;
          read.startedOver = value.waiting;
          get.refresh(self);
        };
        let open = true;
        get.addFinalizer(() => {
          open = false;
        });
        get.subscribe(self, (value) => {
          get.setSelf(value);
          // Showing the answer can close or rebuild this node; the next one pays what is owed.
          if (open && !value.waiting) refreshIf(read.owed, value);
        });
        // Upstream #49750 skipped this refresh when the query's cache had been dropped, and gave
        // the wrappers a zero idle TTL. Both broke file metadata here: a path invalidated while
        // off screen came back stale (fileMetadata.test.ts), so SSHCode keeps the old behavior.
        const current = get.once(self);
        const changed =
          Option.isSome(under) &&
          (Option.isSome(read.under)
            ? !Object.is(read.under.value, under.value)
            : !current.waiting);
        if (Option.isSome(under)) read.under = under;
        refreshIf(read.owed || changed, current);
        return get.once(self);
      },
      { initialValueTarget: self },
    );
  };

/**
 * `Atom.withRefresh`, except the timer stops once the value is final and rests while hidden. It
 * starts when an answer is in, so one that takes longer than the interval is not asked for again.
 */
const refreshEveryUntilFinal =
  <V extends AsyncResult.AsyncResult<unknown, unknown>>(
    intervalMs: number,
    isFinal: (value: V) => boolean,
    whileHidden: boolean,
  ) =>
  <A extends V>(self: Atom.Atom<A>): Atom.Atom<A> =>
    Atom.transform(
      self,
      (get) => {
        const value = get(self);
        if (!value.waiting && !isFinal(value)) {
          get.addFinalizer(afterDelay(intervalMs, () => get.refresh(self), { whileHidden }));
        }
        return value;
      },
      { initialValueTarget: self },
    );

type QueryConnectionSnapshot =
  | readonly [SupervisorConnectionState, Option.Option<RpcSession.RpcSession>]
  | null;

function sameQueryConnection(
  left: QueryConnectionSnapshot | undefined,
  right: QueryConnectionSnapshot,
): boolean {
  if (left === right) return true;
  if (left === undefined || left === null || right === null) return false;
  const [leftState, leftSession] = left;
  const [rightState, rightSession] = right;
  if (leftState.phase !== rightState.phase) return false;
  switch (leftState.phase) {
    case "connecting":
    case "backoff":
      return true;
    case "connected":
      return (
        leftState.generation === rightState.generation &&
        Option.getOrNull(leftSession) === Option.getOrNull(rightSession)
      );
    case "available":
    case "offline":
    case "blocked":
      return leftState.lastFailure === rightState.lastFailure;
  }
}

interface QueryReconnectTracker<A> {
  lastConnection: QueryConnectionSnapshot | undefined;
  needsFetch: boolean;
  hasSettled: boolean;
  settledValue: A | undefined;
  settledAtNanos: bigint | undefined;
}

export function createEnvironmentQueryAtomFamily<R, ER, Input, A, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  options: EnvironmentQueryAtomOptions<
    Input,
    A,
    E,
    | EnvironmentSupervisor.EnvironmentSupervisor
    | EnvironmentRegistry.EnvironmentRegistry
    | AtomRegistry.AtomRegistry
    | R
  >,
): (target: {
  readonly environmentId: EnvironmentIdType;
  readonly input: Input;
}) => Atom.Atom<AsyncResult.AsyncResult<A, E | ER | Error>> {
  const connectionAtom = Atom.family((environmentId: EnvironmentIdType) =>
    runtime.atom(
      followStreamInEnvironment(
        environmentId,
        Stream.unwrap(
          EnvironmentSupervisor.EnvironmentSupervisor.pipe(
            Effect.map((supervisor) =>
              SubscriptionRef.changes(supervisor.state).pipe(
                Stream.zipLatest(SubscriptionRef.changes(supervisor.session)),
                Stream.changesWith(sameQueryConnection),
              ),
            ),
          ),
        ),
      ),
      { initialValue: null },
    ),
  );
  const revalidateOnReconnectOption = options.revalidateOnReconnect ?? "always";
  const staleTimeMs = options.staleTimeMs ?? 30_000;
  const staleTimeNanos = Number.isFinite(staleTimeMs)
    ? BigInt(Math.max(0, Math.round(staleTimeMs))) * 1_000_000n
    : undefined;
  const family = Atom.family((key: string) => {
    const target = parseEnvironmentRpcKey<Input>(key);
    const idleTtlMs = options.idleTtlMs ?? 5 * 60_000;
    const viewIdleTtlMs = options.revalidateOnRemount ? 0 : idleTtlMs;
    const trackers = new WeakMap<AtomRegistry.AtomRegistry, QueryReconnectTracker<A>>();
    const needsDeferredExpiry =
      (revalidateOnReconnectOption === "stale" ||
        typeof revalidateOnReconnectOption === "function") &&
      staleTimeNanos !== undefined;
    const deferredExpiryAtAtom = needsDeferredExpiry
      ? Atom.make<bigint | undefined>(undefined).pipe(Atom.setIdleTTL(idleTtlMs))
      : undefined;
    const responseAtom = runtime
      .atom<
        A,
        | E
        | ConnectionAttemptError
        | EnvironmentRegistry.EnvironmentNotRegisteredError
        | EnvironmentRpcUnavailableError
      >((get) => {
        const connection = Option.getOrNull(
          AsyncResult.value(get(connectionAtom(target.environmentId))),
        );
        const self = get.self<AsyncResult.AsyncResult<A, unknown>>();
        let tracker = trackers.get(get.registry);
        if (tracker === undefined || Option.isNone(self)) {
          tracker = {
            lastConnection: connection,
            needsFetch: true,
            hasSettled: false,
            settledValue: undefined,
            settledAtNanos: undefined,
          };
          trackers.set(get.registry, tracker);
          if (deferredExpiryAtAtom !== undefined) {
            get.registry.set(deferredExpiryAtAtom, undefined);
          }
        } else {
          const connectionChanged = !sameQueryConnection(tracker.lastConnection, connection);
          tracker.lastConnection = connection;
          if (!connectionChanged) {
            // Rebuilt under the same connection state: explicit refresh / SWR / trigger.
            tracker.needsFetch = true;
            if (deferredExpiryAtAtom !== undefined) {
              get.registry.set(deferredExpiryAtAtom, undefined);
            }
          }
        }
        const activeTracker = tracker;
        const registry = get.registry;
        let emitted = false;
        const emit = (value: A) =>
          Effect.sync(() => {
            emitted = true;
            get.setSelf(AsyncResult.success(value, { waiting: true }));
          }).pipe(
            // A value set while the atom builds wins over the build's own
            // result, so a query that then settled synchronously would stay
            // waiting forever. Suspend on a promise (`yieldNow` is drained
            // inside the build) so the settled result arrives asynchronously.
            Effect.andThen(Effect.promise(() => Promise.resolve())),
          );
        const execute = (): Effect.Effect<
          A,
          | E
          | ConnectionAttemptError
          | EnvironmentRegistry.EnvironmentNotRegisteredError
          | EnvironmentRpcUnavailableError,
          | EnvironmentRegistry.EnvironmentRegistry
          | AtomRegistry.AtomRegistry
          | Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
        > => {
          if (connection === null) return Effect.never;
          const [connectionState, session] = connection;
          switch (connectionState.phase) {
            case "connected": {
              if (Option.isNone(session)) return Effect.never;
              const revalidateOnReconnect =
                typeof revalidateOnReconnectOption === "function"
                  ? revalidateOnReconnectOption({
                      environmentId: target.environmentId,
                      registry,
                    })
                  : revalidateOnReconnectOption;
              if (
                revalidateOnReconnect !== "always" &&
                !activeTracker.needsFetch &&
                activeTracker.hasSettled &&
                Option.isSome(self) &&
                AsyncResult.isSuccess(self.value)
              ) {
                if (revalidateOnReconnect === "never") {
                  return Effect.succeed(activeTracker.settledValue as A);
                }
                if (staleTimeNanos === undefined) {
                  return Effect.succeed(activeTracker.settledValue as A);
                }
                return Clock.monotonicTimeNanos.pipe(
                  Effect.flatMap((nowNanos) => {
                    const settledAt = activeTracker.settledAtNanos;
                    const remainingNanos =
                      settledAt !== undefined ? staleTimeNanos - (nowNanos - settledAt) : 0n;
                    if (remainingNanos > 0n) {
                      if (deferredExpiryAtAtom !== undefined && settledAt !== undefined) {
                        registry.set(deferredExpiryAtAtom, settledAt + staleTimeNanos);
                      }
                      return Effect.succeed(activeTracker.settledValue as A);
                    }
                    activeTracker.needsFetch = true;
                    if (deferredExpiryAtAtom !== undefined) {
                      registry.set(deferredExpiryAtAtom, undefined);
                    }
                    return runFetch(session.value);
                  }),
                );
              }
              activeTracker.needsFetch = true;
              if (deferredExpiryAtAtom !== undefined) {
                registry.set(deferredExpiryAtAtom, undefined);
              }
              return runFetch(session.value);
            }
            case "connecting":
            case "backoff":
              return Effect.never;
            case "available":
            case "offline":
            case "blocked":
              activeTracker.needsFetch = true;
              if (deferredExpiryAtAtom !== undefined) {
                registry.set(deferredExpiryAtAtom, undefined);
              }
              if (connectionState.lastFailure !== null) {
                return Effect.fail(connectionState.lastFailure);
              }
              return Effect.fail(
                new EnvironmentRpcUnavailableError({
                  environmentId: target.environmentId,
                  message: "This computer is not connected.",
                }),
              );
          }
        };
        const runFetch = (session: RpcSession.RpcSession) =>
          runInEnvironment(
            target.environmentId,
            options
              .execute(target.input, emit, Option.flatMap(self, AsyncResult.value))
              .pipe(pendingOnceSessionReplaced(session)),
          ).pipe(
            Effect.tap((value) =>
              Clock.monotonicTimeNanos.pipe(
                Effect.map((nowNanos) => {
                  activeTracker.needsFetch = false;
                  activeTracker.hasSettled = true;
                  activeTracker.settledValue = value;
                  activeTracker.settledAtNanos = nowNanos;
                  if (deferredExpiryAtAtom !== undefined) {
                    registry.set(deferredExpiryAtAtom, undefined);
                  }
                }),
              ),
            ),
          );
        // A failed build falls back to the value from before it. One that already showed a newer
        // value sets the failure itself, on top of what is on screen, and then stays open.
        const keepEmitted = <E2, R2>(read: Effect.Effect<A, E2, R2>) =>
          Effect.catchCause(read, (cause) =>
            emitted
              ? Effect.sync(() =>
                  get.setSelf(
                    AsyncResult.failureWithPrevious(cause, {
                      previous: get.self<AsyncResult.AsyncResult<A, E2>>(),
                    }),
                  ),
                ).pipe(Effect.andThen(Effect.never))
              : Effect.failCause(cause),
          );
        if (!options.persistence) return execute().pipe(keepEmitted);
        const persistence = options.persistence;
        const cacheKey = JSON.stringify([options.label, target.input]);
        const previous = Option.flatMap(self, AsyncResult.value);
        return Effect.gen(function* () {
          const cached = Option.isSome(previous)
            ? previous
            : yield* persistence.load(target.environmentId, cacheKey);
          if (
            Option.isSome(cached) &&
            (connection === null || connection[0].phase !== "connected")
          ) {
            return cached.value;
          }
          if (Option.isNone(previous) && Option.isSome(cached)) yield* emit(cached.value);
          return yield* execute().pipe(
            Effect.tap((value) => persistence.save(target.environmentId, cacheKey, value)),
          );
        }).pipe(keepEmitted);
      })
      .pipe((source) =>
        options.revalidateOnRemount ? Atom.setIdleTTL(source, idleTtlMs) : source,
      );
    const queryAtom = responseAtom.pipe(
      Atom.swr({
        staleTime: staleTimeMs,
        revalidateOnMount: options.revalidateOnMount ?? true,
      }),
      Atom.setIdleTTL(viewIdleTtlMs),
    );
    const isFinal = (result: AsyncResult.AsyncResult<A, unknown>) =>
      options.isFinal !== undefined && Option.exists(AsyncResult.value(result), options.isFinal);
    const intervalQuery =
      options.refreshIntervalMs === undefined
        ? queryAtom
        : queryAtom.pipe(
            refreshEveryUntilFinal(
              options.refreshIntervalMs,
              isFinal,
              options.refreshWhileHidden === true,
            ),
          );
    const refreshTrigger = options.refreshTrigger?.(target);
    const triggeredQuery = (
      refreshTrigger === undefined
        ? intervalQuery
        : intervalQuery.pipe(refreshOnSignalWhileRead(refreshTrigger, isFinal))
    ).pipe(Atom.setIdleTTL(viewIdleTtlMs));
    const forView = (atom: typeof triggeredQuery) => {
      const view = atom.pipe(Atom.withLabel(`${options.label}:${key}`));
      // Keep the last answer for a hidden pane. Its timer can rest when showing the
      // pane again checks the answer's age. Expiring media links still refresh.
      return options.revalidateOnRemount &&
        options.refreshIntervalMs !== undefined &&
        !options.refreshWhileHidden
        ? setAtomWhileHidden(view, responseAtom)
        : view;
    };
    if (deferredExpiryAtAtom === undefined) {
      return forView(triggeredQuery);
    }
    // View-lifetime watcher (idleTTL 0) schedules a single refresh when a reconnect-reused
    // stale-window response expires, and cancels immediately when the last view unmounts while
    // `triggeredQuery` keeps the cached data alive for `idleTtlMs`.
    const expiryWatcherAtom = runtime
      .atom((get) => {
        const expiryAtNanos = get(deferredExpiryAtAtom);
        if (expiryAtNanos === undefined) return Effect.void;
        const registry = get.registry;
        return Effect.gen(function* () {
          const nowNanos = yield* Clock.monotonicTimeNanos;
          const remainingNanos = expiryAtNanos - nowNanos;
          if (remainingNanos > 0n) {
            yield* Effect.sleep(Duration.nanos(remainingNanos));
          }
          if (registry.get(deferredExpiryAtAtom) === expiryAtNanos) {
            const currentTracker = trackers.get(registry);
            if (currentTracker !== undefined) {
              currentTracker.needsFetch = true;
            }
            registry.set(deferredExpiryAtAtom, undefined);
            registry.refresh(triggeredQuery);
          }
        });
      })
      .pipe(Atom.setIdleTTL(0));
    return Atom.transform(
      triggeredQuery,
      (get) => {
        get(expiryWatcherAtom);
        return get(triggeredQuery);
      },
      { initialValueTarget: triggeredQuery },
    ).pipe(Atom.setIdleTTL(0), forView);
  });
  return (target) => family(environmentRpcKey(target));
}

export function createEnvironmentSubscriptionAtomFamily<R, ER, Input, A, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  options: EnvironmentSubscriptionAtomOptions<
    Input,
    A,
    E,
    EnvironmentSupervisor.EnvironmentSupervisor | AtomRegistry.AtomRegistry | R
  >,
) {
  const family = Atom.family((key: string) => {
    const target = parseEnvironmentRpcKey<Input>(key);
    return runtime
      .atom((get) => {
        const showFailure = (cause: Cause.Cause<E>) =>
          Effect.sync(() =>
            get.setSelf(
              AsyncResult.failureWithPrevious(cause, {
                previous: get.self<AsyncResult.AsyncResult<A, E>>(),
              }),
            ),
          );
        return followStreamInEnvironment(
          target.environmentId,
          options.subscribe(target.input, showFailure),
        ).pipe(options.completeWhen ? Stream.takeUntil(options.completeWhen) : (stream) => stream);
      })
      .pipe(
        Atom.setIdleTTL(options.idleTtlMs ?? 5 * 60_000),
        Atom.withLabel(
          options.sensitiveInput
            ? `${options.label}:${target.environmentId}`
            : `${options.label}:${key}`,
        ),
      );
  });
  return (target: { readonly environmentId: EnvironmentIdType; readonly input: Input }) =>
    family(environmentRpcKey(target));
}

/**
 * A request whose connection drops ends as interrupted, like one its caller gave up on, and
 * callers say nothing about those. Once the connection it ran on is gone, it is a failure.
 */
export function failWhenConnectionDrops<A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<
  A,
  E | EnvironmentRpcUnavailableError,
  R | EnvironmentSupervisor.EnvironmentSupervisor
> {
  return Effect.gen(function* () {
    const { session, target } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const before = Option.getOrUndefined(yield* SubscriptionRef.get(session));
    return yield* Effect.catchCause(
      effect,
      (cause): Effect.Effect<never, E | EnvironmentRpcUnavailableError> => {
        if (before === undefined || !Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
        return SubscriptionRef.changes(session).pipe(
          Stream.filter((current) => Option.getOrUndefined(current) !== before),
          Stream.runHead,
          // The request can end a moment before its session is taken down.
          Effect.timeoutOption("1 second"),
          Effect.flatMap((gone): Effect.Effect<never, E | EnvironmentRpcUnavailableError> =>
            Option.isNone(gone)
              ? Effect.failCause(cause)
              : Effect.fail(
                  new EnvironmentRpcUnavailableError({
                    environmentId: target.environmentId,
                    message: CONNECTION_DROPPED_MESSAGE,
                  }),
                ),
          ),
        );
      },
    );
  });
}

export function createEnvironmentCommand<R, ER, Input, A, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  options: EnvironmentCommandAtomOptions<
    Input,
    A,
    E,
    EnvironmentSupervisor.EnvironmentSupervisor | EnvironmentRegistry.EnvironmentRegistry | R
  >,
) {
  return createRuntimeCommand(runtime, {
    label: options.label,
    ...(options.scheduler === undefined ? {} : { scheduler: options.scheduler }),
    ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
    execute: (target, registry) =>
      runInEnvironment(
        target.environmentId,
        failWhenConnectionDrops(options.execute(target.input, registry, target.environmentId)),
      ),
  });
}

/** Recheck the actual destination at dispatch, even if the UI already checked access. */
export function provideRpcPermissions<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  registry: AtomRegistry.AtomRegistry,
) {
  return Effect.provideService(RpcPermissionGuard, {
    authorize: (id, method, payload) =>
      createCommandPermissions(runtime, method).authorize(registry, id, payload),
  });
}

export function createEnvironmentRpcQueryAtomFamily<
  R,
  ER,
  TTag extends Exclude<EnvironmentUnaryRpcTag, ClientGuardedRpcTag>,
>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  options: {
    readonly label: string;
    readonly tag: TTag;
    readonly execute?: (
      input: EnvironmentRpcInput<TTag>,
      emit: (value: EnvironmentRpcSuccess<TTag>) => Effect.Effect<void>,
      previous: Option.Option<EnvironmentRpcSuccess<TTag>>,
    ) => Effect.Effect<
      EnvironmentRpcSuccess<TTag>,
      EnvironmentRpcFailure<TTag> | EnvironmentRpcUnavailableError,
      EnvironmentSupervisor.EnvironmentSupervisor | EnvironmentRegistry.EnvironmentRegistry
    >;
    readonly persistence?: QueryPersistence<EnvironmentRpcSuccess<TTag>>;
    readonly staleTimeMs?: number;
    readonly revalidateOnRemount?: boolean;
    readonly revalidateOnReconnect?:
      | "always"
      | "stale"
      | "never"
      | ((target: {
          readonly environmentId: EnvironmentIdType;
          readonly registry: AtomRegistry.AtomRegistry;
        }) => "always" | "stale" | "never");
    readonly idleTtlMs?: number;
    readonly refreshIntervalMs?: number;
    readonly refreshTrigger?: (target: {
      readonly environmentId: EnvironmentIdType;
      readonly input: EnvironmentRpcInput<TTag>;
    }) => Atom.Atom<unknown> | undefined;
    readonly isFinal?: (value: EnvironmentRpcSuccess<TTag>) => boolean;
  },
) {
  return createEnvironmentQueryAtomFamily(runtime, {
    label: options.label,
    ...(options.persistence === undefined ? {} : { persistence: options.persistence }),
    ...(options.staleTimeMs === undefined ? {} : { staleTimeMs: options.staleTimeMs }),
    ...(options.revalidateOnRemount === undefined
      ? {}
      : { revalidateOnRemount: options.revalidateOnRemount }),
    ...(options.revalidateOnReconnect === undefined
      ? {}
      : { revalidateOnReconnect: options.revalidateOnReconnect }),
    ...(options.idleTtlMs === undefined ? {} : { idleTtlMs: options.idleTtlMs }),
    ...(options.refreshIntervalMs === undefined
      ? {}
      : { refreshIntervalMs: options.refreshIntervalMs }),
    ...(options.refreshTrigger === undefined ? {} : { refreshTrigger: options.refreshTrigger }),
    ...(options.isFinal === undefined ? {} : { isFinal: options.isFinal }),
    execute: (
      input: EnvironmentRpcInput<TTag>,
      emit: (value: EnvironmentRpcSuccess<TTag>) => Effect.Effect<void>,
      previous: Option.Option<EnvironmentRpcSuccess<TTag>>,
    ) => options.execute?.(input, emit, previous) ?? request(options.tag, input),
  });
}

/**
 * Keeps a feed alive over a crash on the computer's side, which is also how an older one answers
 * a feed it does not know yet: the failure shows, and the next connection asks again.
 */
const askAgainOnNextConnection = <A, E, R>(
  feed: Stream.Stream<A, E, R>,
  showFailure: (cause: Cause.Cause<E>) => Effect.Effect<void>,
): Stream.Stream<A, E, R | EnvironmentSupervisor.EnvironmentSupervisor> =>
  Stream.catchCause(feed, (cause) =>
    Cause.hasInterrupts(cause)
      ? Stream.failCause(cause)
      : Stream.unwrap(
          Effect.gen(function* () {
            const { session } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
            const failed = Option.getOrNull(yield* SubscriptionRef.get(session));
            yield* showFailure(cause);
            yield* SubscriptionRef.changes(session).pipe(
              Stream.filter((next) => Option.isSome(next) && next.value !== failed),
              Stream.runHead,
            );
            return askAgainOnNextConnection(feed, showFailure);
          }),
        ),
  );

export function createEnvironmentRpcSubscriptionAtomFamily<
  R,
  ER,
  TTag extends EnvironmentSubscriptionRpcTag,
  B = EnvironmentRpcStreamValue<TTag>,
>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  options: {
    readonly label: string;
    readonly tag: TTag;
    readonly idleTtlMs?: number;
    readonly resubscribeOnWakeup?: boolean;
    readonly completeWhen?: (value: B) => boolean;
    readonly transform?: (
      stream: Stream.Stream<
        EnvironmentRpcStreamValue<TTag>,
        EnvironmentRpcStreamFailure<TTag>,
        EnvironmentSupervisor.EnvironmentSupervisor | R
      >,
    ) => Stream.Stream<
      B,
      EnvironmentRpcStreamFailure<TTag>,
      EnvironmentSupervisor.EnvironmentSupervisor | R
    >;
  },
) {
  return createEnvironmentSubscriptionAtomFamily(runtime, {
    label: options.label,
    ...(options.completeWhen === undefined ? {} : { completeWhen: options.completeWhen }),
    ...(options.idleTtlMs === undefined ? {} : { idleTtlMs: options.idleTtlMs }),
    subscribe: (
      input: EnvironmentRpcInput<TTag>,
      showFailure: (cause: Cause.Cause<EnvironmentRpcStreamFailure<TTag>>) => Effect.Effect<void>,
    ) => {
      const stream = options.resubscribeOnWakeup
        ? Stream.unwrap(
            Effect.serviceOption(ConnectionWakeups.ConnectionWakeups).pipe(
              Effect.map((wakeups) =>
                subscribe(options.tag, input, {
                  resubscribe: Option.match(wakeups, {
                    onNone: () => Stream.empty,
                    onSome: (service) =>
                      service.changes.pipe(
                        Stream.filter(ConnectionWakeups.shouldResubscribeAfterWakeup),
                      ),
                  }),
                  onExpectedFailure: () => Effect.void,
                  retryExpectedFailureAfter: "1 second",
                }),
              ),
            ),
          )
        : // Passed on, a refusal would end the feed for good, also for every later connection.
          subscribe(options.tag, input, { onExpectedFailure: showFailure });
      const feed = askAgainOnNextConnection(stream, showFailure);
      return options.transform === undefined
        ? (feed as Stream.Stream<
            B,
            EnvironmentRpcStreamFailure<TTag>,
            EnvironmentSupervisor.EnvironmentSupervisor | R
          >)
        : options.transform(feed);
    },
  });
}

export function createEnvironmentRpcCommand<
  R,
  ER,
  TTag extends EnvironmentUnaryRpcTag,
  Input extends EnvironmentRpcInput<TTag> = EnvironmentRpcInput<TTag>,
>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  options: {
    readonly label: string;
    readonly tag: TTag;
    readonly execute?: (
      input: Input,
    ) => Effect.Effect<
      EnvironmentRpcSuccess<TTag>,
      EnvironmentRpcFailure<TTag> | EnvironmentRpcUnavailableError,
      EnvironmentSupervisor.EnvironmentSupervisor | EnvironmentRegistry.EnvironmentRegistry
    >;
    readonly scheduler?: AtomCommandScheduler;
    readonly concurrency?: AtomCommandConcurrency<{
      readonly environmentId: EnvironmentIdType;
      readonly input: NoInfer<Input>;
    }>;
    readonly onSuccess?: (
      target: {
        readonly environmentId: EnvironmentIdType;
        readonly input: NoInfer<Input>;
      },
      registry: AtomRegistry.AtomRegistry,
      result: EnvironmentRpcSuccess<TTag>,
    ) => Effect.Effect<void, never, R>;
    readonly onSettled?: (
      target: {
        readonly environmentId: EnvironmentIdType;
        readonly input: NoInfer<Input>;
      },
      registry: AtomRegistry.AtomRegistry,
    ) => Effect.Effect<void, never, R>;
  },
) {
  const permissions = createCommandPermissions(runtime, options.tag);
  const command = createEnvironmentCommand(runtime, {
    label: options.label,
    ...(options.scheduler === undefined ? {} : { scheduler: options.scheduler }),
    ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
    execute: (input: Input, registry, environmentId) => {
      const target = {
        environmentId,
        input,
      };
      // Routing requires consent on the origin as well as the actual destination.
      // The transport check below deliberately checks the destination again.
      return permissions.authorize(registry, environmentId, input).pipe(
        Effect.andThen(() => options.execute?.(input) ?? requestGuarded(options.tag, input)),
        provideRpcPermissions(runtime, registry),
        Effect.tap((result) => options.onSuccess?.(target, registry, result) ?? Effect.void),
        Effect.ensuring(options.onSettled?.(target, registry) ?? Effect.void),
      );
    },
  });
  return {
    ...command,
    requiredScopes: permissions.requiredScopes,
    permissionAtom: permissions.permissionAtom,
  };
}
