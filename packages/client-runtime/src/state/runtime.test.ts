import { createTerminalEnvironmentAtoms } from "./terminal.ts";
import { createDeviceEnvironmentAtoms } from "./device.ts";
import { describe, expect, it, vi } from "@effect/vitest";
import { EnvironmentId, ThreadId, WS_METHODS } from "@t3tools/contracts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as TestClock from "effect/testing/TestClock";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { gotNoAnswer } from "../errors/transport.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type * as RpcSession from "../rpc/session.ts";
import type { QueryPersistence } from "./queryPersistence.ts";
import {
  environmentRpcKey,
  createAtomCommandScheduler,
  createEnvironmentCommand,
  createEnvironmentQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  createRuntimeCommand,
  scheduleAtomCommandEffect,
  executeAtomCommand,
  executeAtomQuery,
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  settlePromise,
  squashAtomCommandFailure,
} from "./runtime.ts";

const QUERY_ENVIRONMENT = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("query-environment"),
  label: "Query environment",
  httpBaseUrl: "https://query.example.test",
  wsBaseUrl: "wss://query.example.test",
});

const QUERY_RPC_SESSION = {} as RpcSession.RpcSession;

class TestQueryError extends Schema.TaggedError<TestQueryError>()("TestQueryError", {
  message: Schema.String,
}) {}

const OFFLINE_QUERY_FAILURE = new ConnectionTransientError({
  reason: "transport",
  detail: "Relay is unavailable.",
});

const BLOCKED_QUERY_FAILURE = new ConnectionBlockedError({
  reason: "permission",
  detail: "Access denied.",
});

const decodeDefect = Schema.decodeUnknownSync(Schema.Defect());

function queryConnectionState(
  overrides: Partial<SupervisorConnectionState> = {},
): SupervisorConnectionState {
  return {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
    ...overrides,
  };
}

const makeEnvironmentQueryHarness = Effect.fn("TestEnvironmentQuery.makeHarness")(function* <A, E>(
  execute: Effect.Effect<A, E>,
  {
    refreshTrigger,
    idleTtlMs,
    persistence,
    initialState,
    isFinal,
    staleTimeMs,
    refreshIntervalMs,
    revalidateOnReconnect,
  }: {
    readonly refreshTrigger?: Atom.Atom<unknown>;
    readonly isFinal?: (value: A) => boolean;
    readonly idleTtlMs?: number;
    readonly persistence?: QueryPersistence<A>;
    readonly initialState?: SupervisorConnectionState;
    readonly staleTimeMs?: number;
    readonly refreshIntervalMs?: number;
    readonly revalidateOnReconnect?: "always" | "stale" | "never";
  } = {},
) {
  const supervisorState = yield* SubscriptionRef.make(initialState ?? queryConnectionState());
  const supervisorSession = yield* SubscriptionRef.make(Option.some(QUERY_RPC_SESSION));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: QUERY_ENVIRONMENT,
    state: supervisorState,
    session: supervisorSession,
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream,
    stateChanges: () => SubscriptionRef.changes(supervisorState),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    Layer.merge(
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
    ),
  );
  const family = createEnvironmentQueryAtomFamily(runtime, {
    label: "test.environment-query",
    staleTimeMs: staleTimeMs ?? 60_000,
    ...(revalidateOnReconnect === undefined ? {} : { revalidateOnReconnect }),
    ...(persistence === undefined ? {} : { persistence }),
    execute: () => execute,
    ...(refreshTrigger === undefined ? {} : { refreshTrigger: () => refreshTrigger }),
    ...(idleTtlMs === undefined ? {} : { idleTtlMs }),
    ...(isFinal === undefined ? {} : { isFinal }),
    ...(refreshIntervalMs === undefined ? {} : { refreshIntervalMs }),
  });

  return {
    atom: family({ environmentId: QUERY_ENVIRONMENT.environmentId, input: undefined }),
    atomOf: (input: string) => family({ environmentId: QUERY_ENVIRONMENT.environmentId, input }),
    runtime,
    supervisorSession,
    supervisorState,
  };
});

/**
 * Reads a query's settled value without leaving it mounted. `getResult` resumes from inside the
 * query's listener, so it only unsubscribes once the reader yields.
 */
const readEnvironmentQuery = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) =>
  AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
    Effect.tap(() => Effect.yieldNow),
  );

const mountEnvironmentQuery = Effect.fn("TestEnvironmentQuery.mount")(function* <A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) {
  const registry = AtomRegistry.make();
  const unmount = registry.mount(atom);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unmount();
      registry.dispose();
    }),
  );
  return registry;
});

describe("settleAsyncResult", () => {
  it("preserves successful values and typed failures", async () => {
    const success = await settleAsyncResult(() => Promise.resolve(Exit.succeed("done")));
    expect(AsyncResult.isSuccess(success)).toBe(true);
    if (AsyncResult.isSuccess(success)) {
      expect(success.value).toBe("done");
    }

    const expectedFailure = new Error("request failed");
    const failure = await settleAsyncResult(() => Promise.resolve(Exit.fail(expectedFailure)));
    expect(AsyncResult.isFailure(failure)).toBe(true);
    if (AsyncResult.isFailure(failure)) {
      expect(Cause.hasDies(failure.cause)).toBe(false);
      expect(Cause.squash(failure.cause)).toBe(expectedFailure);
    }
  });

  it("encodes thrown and rejected promises as defects", async () => {
    const thrownDefect = new Error("thrown defect");
    const thrown = await settleAsyncResult<void, never>(() => {
      throw thrownDefect;
    });
    expect(AsyncResult.isFailure(thrown)).toBe(true);
    if (AsyncResult.isFailure(thrown)) {
      expect(Cause.hasDies(thrown.cause)).toBe(true);
      expect(Cause.squash(thrown.cause)).toBe(thrownDefect);
    }

    const rejectedDefect = new Error("rejected defect");
    const rejected = await settleAsyncResult<void, never>(() => Promise.reject(rejectedDefect));
    expect(AsyncResult.isFailure(rejected)).toBe(true);
    if (AsyncResult.isFailure(rejected)) {
      expect(Cause.hasDies(rejected.cause)).toBe(true);
      expect(Cause.squash(rejected.cause)).toBe(rejectedDefect);
    }
  });
});

describe("atom command result helpers", () => {
  it("maps successful command values", () => {
    const result = mapAtomCommandResult(AsyncResult.success(2), (value) => value * 3);

    expect(result._tag).toBe("Success");
    if (result._tag === "Success") {
      expect(result.value).toBe(6);
    }
  });

  it("preserves failures while mapping", () => {
    const result = mapAtomCommandResult(
      AsyncResult.failure<number, string>(Cause.fail("nope")),
      (value) => value * 3,
    );

    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(Cause.squash(result.cause)).toBe("nope");
    }
  });

  it("distinguishes interruption from other failures", () => {
    const interrupted = AsyncResult.failure(Cause.interrupt(1));
    const failed = AsyncResult.failure(Cause.fail("nope"));

    expect(isAtomCommandInterrupted(interrupted)).toBe(true);
    expect(isAtomCommandInterrupted(failed)).toBe(false);
    expect(squashAtomCommandFailure(failed)).toBeInstanceOf(Error);
    expect((squashAtomCommandFailure(failed) as Error).message).toBe("nope");
  });

  it("wraps a string defect that came back over RPC so callers can show its text", () => {
    const defect = decodeDefect(
      "RPC contract is registered but unavailable in the control plane: projectClone.start",
    );
    const error = squashAtomCommandFailure({ cause: Cause.die(defect) });

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "RPC contract is registered but unavailable in the control plane: projectClone.start",
    );
  });

  it("settles raw promise boundaries as successes or defects", async () => {
    const success = await settlePromise(() => Promise.resolve("done"));
    expect(success._tag).toBe("Success");

    const defect = new Error("raw promise rejected");
    const failure = await settlePromise(() => Promise.reject(defect));
    expect(failure._tag).toBe("Failure");
    if (failure._tag === "Failure") {
      expect(Cause.hasDies(failure.cause)).toBe(true);
      expect(Cause.squash(failure.cause)).toBe(defect);
    }
  });

  it("logs command errors as text without handing the console the command's context", async () => {
    using warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    using error = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = new TestQueryError({ message: "Could not save the file" });
    const result = await executeAtomCommand(() => Promise.resolve(Exit.fail(failed)), {
      label: "save",
    });
    await executeAtomCommand(() => Promise.reject(new Error("Broken view")), { label: "open" });

    expect(warn).toHaveBeenCalledWith(
      "[atom-command] save failed",
      expect.stringContaining(failed.message),
    );
    expect(error).toHaveBeenCalledWith(
      "[atom-command] open defected",
      expect.stringContaining("Broken view"),
    );
    expect(result._tag === "Failure" && Cause.squash(result.cause)).toBe(failed);
  });

  it("still returns a defect whose stack cannot be formatted", async () => {
    using _error = vi.spyOn(console, "error").mockImplementation(() => {});
    const defect = {
      get stack() {
        throw new Error("unavailable");
      },
    };
    const result = await executeAtomCommand(() => Promise.reject(defect));
    expect(result._tag === "Failure" && Cause.squash(result.cause)).toBe(defect);
  });

  it("reports expected failures and defects through separate policies", async () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    const reporter = {
      warn: (message: string) => {
        warnings.push(message);
      },
      error: (message: string) => {
        errors.push(message);
      },
    };

    await executeAtomCommand(() => Promise.resolve(Exit.fail("nope")), { label: "save" }, reporter);
    await executeAtomCommand(
      () => Promise.resolve(Exit.fail("ignored")),
      { label: "quiet save", reportFailure: false },
      reporter,
    );
    await executeAtomCommand(
      () => Promise.reject(new Error("defect")),
      { label: "quiet save", reportFailure: false },
      reporter,
    );
    await executeAtomCommand(
      () => Promise.resolve(Exit.interrupt(1)),
      { label: "interrupted" },
      reporter,
    );

    expect(warnings).toEqual(["[atom-command] save failed"]);
    expect(errors).toEqual(["[atom-command] quiet save defected"]);
  });
});

describe("environmentRpcKey", () => {
  it("isolates subscription state by environment and cwd", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const originalTarget = {
      environmentId,
      input: { cwd: "/repo/original" },
    };
    const nextTarget = {
      environmentId,
      input: { cwd: "/repo/next" },
    };

    expect(environmentRpcKey(originalTarget)).not.toBe(environmentRpcKey(nextTarget));
    expect(environmentRpcKey(originalTarget)).toBe(environmentRpcKey({ ...originalTarget }));
    expect(
      environmentRpcKey({
        environmentId: EnvironmentId.make("environment-2"),
        input: originalTarget.input,
      }),
    ).not.toBe(environmentRpcKey(originalTarget));
  });
});

describe("subscriptions after a network change", () => {
  it.effect("refreshes a side answer on the same socket when the network returns", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
        const subscribed = yield* Queue.unbounded<number>();
        let subscriptions = 0;
        const client = {
          [WS_METHODS.sideChatSubscribe]: () =>
            Stream.fromEffect(Queue.offer(subscribed, ++subscriptions).pipe(Effect.as(null))).pipe(
              Stream.concat(Stream.never),
            ),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: QUERY_ENVIRONMENT,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some({ client } as RpcSession.RpcSession)),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          followStream: (_environmentId: EnvironmentId, source: Stream.Stream<unknown>) =>
            source.pipe(
              Stream.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            ),
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(Clock.Clock, yield* Clock.Clock),
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            ConnectionWakeups.layer({ changes: Stream.fromQueue(wakeups) }),
          ),
        );
        const family = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
          label: "test.side-chat",
          tag: WS_METHODS.sideChatSubscribe,
          resubscribeOnWakeup: true,
        });
        const registry = AtomRegistry.make();
        const unsubscribe = registry.mount(
          family({
            environmentId: QUERY_ENVIRONMENT.environmentId,
            input: { threadId: ThreadId.make("thread") },
          }),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unsubscribe();
            registry.dispose();
          }),
        );
        expect(yield* Queue.take(subscribed)).toBe(1);
        yield* TestClock.adjust("3 seconds");
        yield* Queue.offer(wakeups, "network-changed");
        expect(yield* Queue.take(subscribed)).toBe(2);
        yield* TestClock.adjust("3 seconds");
        yield* Queue.offer(wakeups, "application-active-reconnect");
        expect(yield* Queue.take(subscribed)).toBe(3);
      }),
    ),
  );
});

describe("a subscription the computer refuses", () => {
  const failure = new TestQueryError({ message: "The schedules could not be read." });
  // An older computer answers a feed it does not know yet like this, until it is updated.
  const unknown = `Unknown request tag: ${WS_METHODS.scheduledTasksSubscribe}`;
  it.effect.each([
    ["refused", Stream.fail(failure), failure, false],
    ["unknown to it", Stream.die(unknown), unknown, false],
    ["unknown to it, and asked again after a wake", Stream.die(unknown), unknown, true],
  ] as const)(
    "shows why, and works again on the next connection: %s",
    ([, refusal, reason, resubscribeOnWakeup]) =>
      Effect.gen(function* () {
        const harness = yield* makeEnvironmentQueryHarness(Effect.void);
        const answering = (answer: Stream.Stream<unknown, unknown>) =>
          Option.some({
            client: { [WS_METHODS.scheduledTasksSubscribe]: () => answer },
          } as unknown as RpcSession.RpcSession);
        yield* SubscriptionRef.set(harness.supervisorSession, answering(refusal));
        const atom = createEnvironmentRpcSubscriptionAtomFamily(harness.runtime, {
          label: "test.refused-subscription",
          tag: WS_METHODS.scheduledTasksSubscribe,
          resubscribeOnWakeup,
        })({ environmentId: QUERY_ENVIRONMENT.environmentId, input: {} });
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        yield* AtomRegistry.mount(registry, atom);
        yield* TestClock.adjust("1 second");
        const refused = registry.get(atom);
        expect(refused._tag === "Failure" && Cause.squash(refused.cause)).toBe(reason);

        const tasks = { tasks: [] };
        yield* SubscriptionRef.set(
          harness.supervisorSession,
          answering(Stream.concat(Stream.make(tasks), Stream.never)),
        );
        yield* TestClock.adjust("1 second");
        const later = registry.get(atom);
        expect(later._tag === "Success" && later.value).toBe(tasks);
      }).pipe(Effect.scoped),
  );
});

describe("finite environment subscription lifecycle", () => {
  it.effect(
    "exposes early values and settles on the terminal value without waiting for a reconnect",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const releaseFinal = yield* Deferred.make<void>();
          const sawEarly = yield* Deferred.make<void>();
          const sawFinal = yield* Deferred.make<void>();
          const closed = yield* Deferred.make<void>();
          const stream = Stream.concat(
            Stream.succeed({ complete: false, count: 1 }),
            Stream.fromEffect(
              Deferred.await(releaseFinal).pipe(Effect.as({ complete: true, count: 123 })),
            ),
          ).pipe(Stream.ensuring(Deferred.succeed(closed, undefined)));
          // Following a registered environment normally remains open for replacements.
          const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
            followStream: (_environmentId: EnvironmentId, source: typeof stream) =>
              Stream.concat(source, Stream.never),
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
          const runtime = Atom.runtime(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
          );
          const family = createEnvironmentSubscriptionAtomFamily(runtime, {
            label: "test.finite-subscription",
            subscribe: () => stream,
            completeWhen: (value) => value.complete,
            idleTtlMs: 0,
          });
          const atom = family({ environmentId: QUERY_ENVIRONMENT.environmentId, input: undefined });
          const registry = AtomRegistry.make();
          const observed: Array<
            AsyncResult.AsyncResult<{ complete: boolean; count: number }, unknown>
          > = [];
          const unsubscribe = registry.subscribe(
            atom,
            (result) => {
              observed.push(result);
              if (AsyncResult.isSuccess(result)) {
                if (!result.value.complete) Deferred.doneUnsafe(sawEarly, Exit.void);
                if (result.value.complete && !result.waiting)
                  Deferred.doneUnsafe(sawFinal, Exit.void);
              }
            },
            { immediate: true },
          );
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              unsubscribe();
              registry.dispose();
            }),
          );
          yield* Deferred.await(sawEarly);
          const early = registry.get(atom);
          expect(AsyncResult.isSuccess(early) && early.value.count).toBe(1);
          expect(early.waiting).toBe(true);
          yield* Deferred.succeed(releaseFinal, undefined);
          yield* Deferred.await(sawFinal);
          yield* Deferred.await(closed);
          const final = registry.get(atom);
          expect(AsyncResult.isSuccess(final) && final.value.count).toBe(123);
          expect(final.waiting).toBe(false);
          expect(observed.some((result) => AsyncResult.isFailure(result))).toBe(false);
        }),
      ),
  );
});

describe("environment query lifecycle", () => {
  it.effect(
    "retries an interrupted query without exposing a failure during session replacement",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const firstStarted = Latch.makeUnsafe();
          const failFirst = Latch.makeUnsafe();
          const firstSettled = Latch.makeUnsafe();
          const unavailable = new EnvironmentRpcUnavailableError({
            environmentId: QUERY_ENVIRONMENT.environmentId,
            message: "Query environment is not connected.",
          });
          let executions = 0;
          const execute = Effect.suspend(() => {
            executions += 1;
            if (executions > 1) {
              return Effect.succeed("recovered");
            }
            firstStarted.openUnsafe();
            return failFirst.await.pipe(
              Effect.andThen(Effect.fail(unavailable)),
              Effect.ensuring(
                Effect.sync(() => {
                  firstSettled.openUnsafe();
                }),
              ),
            );
          });
          const harness = yield* makeEnvironmentQueryHarness(execute);
          const registry = AtomRegistry.make();
          const observed: Array<AsyncResult.AsyncResult<string, unknown>> = [];
          const unsubscribe = registry.subscribe(
            harness.atom,
            (result) => {
              observed.push(result);
            },
            { immediate: true },
          );
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              unsubscribe();
              registry.dispose();
            }),
          );

          yield* firstStarted.await;
          yield* SubscriptionRef.set(harness.supervisorSession, Option.none());
          yield* Effect.yieldNow;
          failFirst.openUnsafe();
          yield* firstSettled.await;
          yield* Effect.yieldNow;

          expect(observed.some(AsyncResult.isFailure)).toBe(false);

          yield* SubscriptionRef.set(
            harness.supervisorState,
            queryConnectionState({ phase: "connecting", stage: "preparing" }),
          );
          yield* Effect.yieldNow;
          yield* SubscriptionRef.set(
            harness.supervisorState,
            queryConnectionState({
              phase: "backoff",
              stage: null,
              lastFailure: new ConnectionTransientError({
                reason: "transport",
                detail: "Relay session is reconnecting.",
              }),
              retryAt: 1,
            }),
          );
          yield* Effect.yieldNow;

          yield* SubscriptionRef.set(harness.supervisorSession, Option.some(QUERY_RPC_SESSION));
          yield* SubscriptionRef.set(
            harness.supervisorState,
            queryConnectionState({ generation: 2 }),
          );
          expect(
            yield* AtomRegistry.getResult(registry, harness.atom, {
              suspendOnWaiting: true,
            }),
          ).toBe("recovered");
        }),
      ),
  );

  it.effect("keeps a query pending when it loses its session before the atom sees the change", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const firstStarted = Latch.makeUnsafe();
        const failFirst = Latch.makeUnsafe();
        const firstSettled = Latch.makeUnsafe();
        let executions = 0;
        const execute = Effect.suspend(() => {
          executions += 1;
          if (executions > 1) {
            return Effect.succeed("recovered");
          }
          firstStarted.openUnsafe();
          return failFirst.await.pipe(
            Effect.andThen(
              Effect.fail(
                new EnvironmentRpcUnavailableError({
                  environmentId: QUERY_ENVIRONMENT.environmentId,
                  message: "Query environment is not connected.",
                }),
              ),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                firstSettled.openUnsafe();
              }),
            ),
          );
        });
        const harness = yield* makeEnvironmentQueryHarness(execute);
        const registry = AtomRegistry.make();
        const observed: Array<AsyncResult.AsyncResult<string, unknown>> = [];
        const unsubscribe = registry.subscribe(
          harness.atom,
          (result) => {
            observed.push(result);
          },
          { immediate: true },
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unsubscribe();
            registry.dispose();
          }),
        );

        yield* firstStarted.await;
        // No yield before the failure: the request finds its session gone
        // before the atom has processed the session change.
        yield* SubscriptionRef.set(harness.supervisorSession, Option.none());
        failFirst.openUnsafe();
        yield* firstSettled.await;
        yield* Effect.yieldNow;

        expect(observed.some(AsyncResult.isFailure)).toBe(false);

        yield* SubscriptionRef.set(harness.supervisorSession, Option.some(QUERY_RPC_SESSION));
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ generation: 2 }),
        );
        expect(
          yield* AtomRegistry.getResult(registry, harness.atom, {
            suspendOnWaiting: true,
          }),
        ).toBe("recovered");
        expect(observed.some(AsyncResult.isFailure)).toBe(false);
      }),
    ),
  );

  it.effect("fails a query that reports unavailable while its session is still live", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const unavailable = new EnvironmentRpcUnavailableError({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          message: "The environment did not respond to the request.",
        });
        const harness = yield* makeEnvironmentQueryHarness(Effect.fail(unavailable));
        const registry = yield* mountEnvironmentQuery(harness.atom);

        const exit = yield* AtomRegistry.getResult(registry, harness.atom, {
          suspendOnWaiting: true,
        }).pipe(Effect.exit);

        expect(exit).toStrictEqual(Exit.fail(unavailable));
      }),
    ),
  );

  it.effect.each([
    {
      condition: "after a manual disconnect",
      state: queryConnectionState({
        desired: false,
        phase: "available",
        stage: null,
        attempt: 0,
      }),
      expectedFailure: null,
    },
    {
      condition: "while the environment is offline",
      state: queryConnectionState({
        network: "offline",
        phase: "offline",
        stage: null,
        lastFailure: OFFLINE_QUERY_FAILURE,
      }),
      expectedFailure: OFFLINE_QUERY_FAILURE,
    },
    {
      condition: "when connection recovery is blocked",
      state: queryConnectionState({
        phase: "blocked",
        stage: null,
        lastFailure: BLOCKED_QUERY_FAILURE,
      }),
      expectedFailure: BLOCKED_QUERY_FAILURE,
    },
  ] as const)("settles as unavailable $condition", ({ state, expectedFailure }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeEnvironmentQueryHarness(Effect.succeed("connected"));
        const registry = yield* mountEnvironmentQuery(harness.atom);

        expect(
          yield* AtomRegistry.getResult(registry, harness.atom, {
            suspendOnWaiting: true,
          }),
        ).toBe("connected");

        yield* SubscriptionRef.set(harness.supervisorState, state);
        yield* Effect.yieldNow;

        const result = registry.get(harness.atom);
        expect(AsyncResult.isFailure(result)).toBe(true);
        expect(result.waiting).toBe(false);
        if (AsyncResult.isFailure(result) && expectedFailure !== null) {
          expect(Cause.squash(result.cause)).toBe(expectedFailure);
        }
      }),
    ),
  );

  it.effect("keeps a genuine query failure settled while reconnecting", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const expectedFailure = new TestQueryError({ message: "Query failed." });
        const firstStarted = Latch.makeUnsafe();
        const failFirst = Latch.makeUnsafe();
        const refreshStarted = Latch.makeUnsafe();
        const finishRefresh = Latch.makeUnsafe();
        let executions = 0;
        const execute = Effect.suspend(() => {
          executions += 1;
          if (executions === 1) {
            firstStarted.openUnsafe();
            return failFirst.await.pipe(Effect.andThen(Effect.fail(expectedFailure)));
          }
          refreshStarted.openUnsafe();
          return finishRefresh.await.pipe(Effect.as("recovered"));
        });
        const harness = yield* makeEnvironmentQueryHarness(execute);
        const registry = yield* mountEnvironmentQuery(harness.atom);

        yield* firstStarted.await;
        failFirst.openUnsafe();
        const initial = yield* AtomRegistry.getResult(registry, harness.atom, {
          suspendOnWaiting: true,
        }).pipe(Effect.exit);
        expect(Exit.isFailure(initial)).toBe(true);
        if (Exit.isFailure(initial)) {
          expect(Cause.squash(initial.cause)).toBe(expectedFailure);
        }

        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ phase: "connecting", stage: "opening" }),
        );
        yield* Effect.yieldNow;

        const refreshing = registry.get(harness.atom);
        expect(AsyncResult.isFailure(refreshing)).toBe(true);
        expect(refreshing.waiting).toBe(true);
        if (AsyncResult.isFailure(refreshing)) {
          expect(Cause.squash(refreshing.cause)).toBe(expectedFailure);
        }

        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ generation: 2 }),
        );
        yield* refreshStarted.await;
        finishRefresh.openUnsafe();
        expect(
          yield* AtomRegistry.getResult(registry, harness.atom, {
            suspendOnWaiting: true,
          }),
        ).toBe("recovered");
      }),
    ),
  );

  it.effect("retains the last successful value while reconnecting", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const refreshStarted = Latch.makeUnsafe();
        const finishRefresh = Latch.makeUnsafe();
        let executions = 0;
        const execute = Effect.suspend(() => {
          executions += 1;
          if (executions === 1) {
            return Effect.succeed("cached");
          }
          refreshStarted.openUnsafe();
          return finishRefresh.await.pipe(Effect.as("updated"));
        });
        const harness = yield* makeEnvironmentQueryHarness(execute);
        const registry = yield* mountEnvironmentQuery(harness.atom);

        expect(
          yield* AtomRegistry.getResult(registry, harness.atom, {
            suspendOnWaiting: true,
          }),
        ).toBe("cached");

        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ phase: "connecting", stage: "opening" }),
        );
        yield* Effect.yieldNow;
        expect(registry.get(harness.atom)).toMatchObject({
          _tag: "Success",
          value: "cached",
          waiting: true,
        });

        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({
            phase: "backoff",
            stage: null,
            lastFailure: new ConnectionTransientError({
              reason: "transport",
              detail: "Retrying.",
            }),
            retryAt: 1,
          }),
        );
        yield* Effect.yieldNow;
        expect(registry.get(harness.atom)).toMatchObject({
          _tag: "Success",
          value: "cached",
          waiting: true,
        });

        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ generation: 2 }),
        );
        yield* refreshStarted.await;
        expect(registry.get(harness.atom)).toMatchObject({
          _tag: "Success",
          value: "cached",
          waiting: true,
        });

        finishRefresh.openUnsafe();
        expect(
          yield* AtomRegistry.getResult(registry, harness.atom, {
            suspendOnWaiting: true,
          }),
        ).toBe("updated");
      }),
    ),
  );

  it.effect("refreshes on its trigger while read, and once on its next read when idle", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let executions = 0;
        const trigger = Atom.make(0).pipe(Atom.keepAlive);
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => (executions += 1)),
          { refreshTrigger: trigger },
        );
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const read = readEnvironmentQuery(registry, harness.atom);

        const unmount = registry.mount(harness.atom);
        expect(yield* read).toBe(1);
        registry.set(trigger, 1);
        expect(yield* read).toBe(2);

        // Unmounted, the query stays alive on its idle TTL, but nothing reads it.
        unmount();
        registry.set(trigger, 2);
        registry.set(trigger, 3);
        expect(executions).toBe(2);

        expect(yield* read).toBe(3);
      }),
    ),
  );

  it.effect("stops refreshing on its trigger once the value is final", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let executions = 0;
        const trigger = Atom.make(0).pipe(Atom.keepAlive);
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => (executions += 1)),
          { refreshTrigger: trigger, isFinal: (value) => value >= 2 },
        );
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const read = readEnvironmentQuery(registry, harness.atom);

        registry.mount(harness.atom);
        expect(yield* read).toBe(1);
        registry.set(trigger, 1);
        expect(yield* read).toBe(2);
        registry.set(trigger, 2);
        expect(yield* read).toBe(2);
        expect(executions).toBe(2);
      }),
    ),
  );

  it.effect("keeps an idle query when its trigger recomputes to the same value", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let executions = 0;
        const settings = Atom.make({ theme: "dark" }).pipe(Atom.keepAlive);
        const trigger = Atom.make((get) => JSON.stringify([get(settings) !== null]));
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => (executions += 1)),
          { refreshTrigger: trigger },
        );
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const read = readEnvironmentQuery(registry, harness.atom);

        const unmount = registry.mount(harness.atom);
        expect(yield* read).toBe(1);
        unmount();
        registry.set(settings, { theme: "light" });
        expect(yield* read).toBe(1);
        expect(executions).toBe(1);
      }),
    ),
  );

  it.effect("refreshes an idle query the registry swept and rebuilt after its trigger moved", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Only the registry's idle-TTL sweeps run on these; effects keep their own scheduler.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        let executions = 0;
        const trigger = Atom.make(0).pipe(Atom.keepAlive);
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => (executions += 1)),
          { refreshTrigger: trigger, idleTtlMs: 1_000 },
        );
        const registry = AtomRegistry.make({ timeoutResolution: 100 });
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const read = readEnvironmentQuery(registry, harness.atom);

        const unmount = registry.mount(harness.atom);
        expect(yield* read).toBe(1);
        unmount();
        // Lets the registry start the query node's idle TTL.
        yield* Effect.yieldNow;
        vi.advanceTimersByTime(500);
        registry.set(trigger, 1);
        yield* Effect.yieldNow;
        // Sweeps the query node but not the data it read, whose idle TTL started with the trigger.
        vi.advanceTimersByTime(700);
        expect(executions).toBe(1);

        expect(yield* read).toBe(2);
      }),
    ),
  );

  it.effect("shows an answer although its trigger moves faster than the answers come", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let version = 0;
        const trigger = Atom.make(0).pipe(Atom.keepAlive);
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.suspend(() => {
            const read = version;
            return Effect.sleep("5 seconds").pipe(Effect.as(read));
          }),
          { refreshTrigger: trigger },
        );
        const registry = yield* mountEnvironmentQuery(harness.atom);
        const shown: number[] = [];
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            registry.subscribe(harness.atom, (result) => {
              if (result._tag === "Success" && !result.waiting) shown.push(result.value);
            }),
          ),
          (unsubscribe) => Effect.sync(unsubscribe),
        );
        for (version = 1; version <= 30; version += 1) {
          registry.set(trigger, version);
          yield* TestClock.adjust("1 second");
        }
        expect(shown.length).toBeGreaterThan(2);
        // The last move is never lost.
        yield* TestClock.adjust("20 seconds");
        expect(shown.at(-1)).toBeGreaterThanOrEqual(30);
        expect(registry.get(harness.atom).waiting).toBe(false);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("ends quietly when the answer closes the app while a change still waits", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const trigger = Atom.make(0).pipe(Atom.keepAlive);
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sleep("5 seconds").pipe(Effect.as("answer")),
          { refreshTrigger: trigger },
        );
        const registry = AtomRegistry.make();
        let shown: string | undefined;
        registry.subscribe(
          harness.atom,
          (result) => {
            if (result._tag !== "Success" || result.waiting) return;
            shown = result.value;
            registry.dispose();
          },
          { immediate: true },
        );
        // The first change starts the read over, the second waits for its answer.
        for (const change of [1, 2]) {
          registry.set(trigger, change);
          yield* TestClock.adjust("1 second");
        }
        yield* TestClock.adjust("5 seconds");
        expect(shown).toBe("answer");
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("waits for an answer that takes longer than its refresh interval", () =>
    Effect.scoped(
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        const answers = yield* Queue.unbounded<string>();
        let asked = 0;
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.suspend(() => {
            asked += 1;
            return Queue.take(answers);
          }),
          { refreshIntervalMs: 15_000 },
        );
        const registry = yield* mountEnvironmentQuery(harness.atom);
        yield* Effect.yieldNow;
        for (const answer of ["first", "second"]) {
          const before = asked;
          vi.advanceTimersByTime(60_000);
          yield* Effect.yieldNow;
          expect(asked).toBe(before);
          yield* Queue.offer(answers, answer);
          expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(answer);
          vi.advanceTimersByTime(15_000);
          yield* Effect.yieldNow;
          expect(asked).toBe(before + 1);
        }
      }),
    ),
  );

  it.effect("asks nothing while the window is hidden, and at once when it is shown again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const listeners = new Set<() => void>();
        const page = {
          visibilityState: "visible",
          addEventListener: (_: string, listener: () => void) => listeners.add(listener),
          removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
        };
        const show = (visibilityState: string) => {
          page.visibilityState = visibilityState;
          for (const listener of listeners) listener();
        };
        vi.stubGlobal("document", page);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            vi.useRealTimers();
            vi.unstubAllGlobals();
          }),
        );
        let executions = 0;
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => (executions += 1)),
          { refreshIntervalMs: 15_000 },
        );
        const registry = yield* mountEnvironmentQuery(harness.atom);
        const read = readEnvironmentQuery(registry, harness.atom);
        const minutes = Effect.fnUntraced(function* (count: number) {
          for (let step = 0; step < count * 4; step += 1) {
            vi.advanceTimersByTime(15_000);
            yield* read;
          }
        });
        yield* read;
        yield* minutes(1);
        expect(executions).toBe(5);

        show("hidden");
        yield* minutes(10);
        expect(executions).toBe(5);

        show("visible");
        yield* read;
        expect(executions).toBe(6);
        yield* minutes(1);
        expect(executions).toBe(10);
        expect(listeners.size).toBe(0);
      }),
    ),
  );
});

describe("Atom.fn mutation semantics", () => {
  it.effect("interrupts the previous invocation when the same mutation atom is written again", () =>
    Effect.gen(function* () {
      const firstLatch = Latch.makeUnsafe();
      const secondLatch = Latch.makeUnsafe();
      const interrupted: string[] = [];
      const mutation = Atom.fn((id: "first" | "second") =>
        (id === "first" ? firstLatch : secondLatch).await.pipe(
          Effect.as(id),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted.push(id);
            }),
          ),
        ),
      );
      const registry = AtomRegistry.make();
      const unmount = registry.mount(mutation);

      registry.set(mutation, "first");
      registry.set(mutation, "second");
      yield* Effect.yieldNow;

      expect(interrupted).toEqual(["first"]);

      secondLatch.openUnsafe();
      expect(
        yield* AtomRegistry.getResult(registry, mutation, {
          suspendOnWaiting: true,
        }),
      ).toBe("second");

      unmount();
      registry.dispose();
    }),
  );

  it.effect("keeps stream mutations waiting until the final emitted value", () =>
    Effect.gen(function* () {
      const completionLatch = Latch.makeUnsafe();
      const mutation = Atom.fn(() =>
        Stream.make("progress").pipe(
          Stream.concat(Stream.fromEffect(completionLatch.await.pipe(Effect.as("done")))),
        ),
      );
      const registry = AtomRegistry.make();
      const unmount = registry.mount(mutation);

      registry.set(mutation, undefined);

      const progress = registry.get(mutation);
      expect(AsyncResult.isSuccess(progress)).toBe(true);
      if (AsyncResult.isSuccess(progress)) {
        expect(progress.value).toBe("progress");
        expect(progress.waiting).toBe(true);
      }

      completionLatch.openUnsafe();
      expect(
        yield* AtomRegistry.getResult(registry, mutation, {
          suspendOnWaiting: true,
        }),
      ).toBe("done");

      unmount();
      registry.dispose();
    }),
  );

  it.effect(
    "allows concurrent effects to finish but does not correlate results to individual writes",
    () =>
      Effect.gen(function* () {
        const firstLatch = Latch.makeUnsafe();
        const secondLatch = Latch.makeUnsafe();
        const mutation = Atom.fn<never, "first" | "second", "first" | "second">(
          (id: "first" | "second") =>
            (id === "first" ? firstLatch : secondLatch).await.pipe(Effect.as(id)),
          { concurrent: true },
        );
        const registry = AtomRegistry.make();
        const unmount = registry.mount(mutation);

        registry.set(mutation, "first");
        const firstResult = yield* AtomRegistry.getResult(registry, mutation, {
          suspendOnWaiting: true,
        }).pipe(Effect.forkChild({ startImmediately: true }));
        registry.set(mutation, "second");
        const secondResult = yield* AtomRegistry.getResult(registry, mutation, {
          suspendOnWaiting: true,
        }).pipe(Effect.forkChild({ startImmediately: true }));

        secondLatch.openUnsafe();
        yield* Effect.yieldNow;

        const stillWaiting = registry.get(mutation);
        expect(stillWaiting.waiting).toBe(true);

        firstLatch.openUnsafe();

        expect(yield* Fiber.join(firstResult)).toBe("first");
        expect(yield* Fiber.join(secondResult)).toBe("first");

        unmount();
        registry.dispose();
      }),
  );
});

describe("executeAtomQuery", () => {
  it("keeps concurrent query results correlated to their atoms", async () => {
    const firstLatch = Latch.makeUnsafe();
    const secondLatch = Latch.makeUnsafe();
    const firstAtom = Atom.make(firstLatch.await.pipe(Effect.as("first")));
    const secondAtom = Atom.make(secondLatch.await.pipe(Effect.as("second")));
    const registry = AtomRegistry.make();

    const firstResult = executeAtomQuery(registry, firstAtom);
    const secondResult = executeAtomQuery(registry, secondAtom);

    secondLatch.openUnsafe();
    firstLatch.openUnsafe();

    const [first, second] = await Promise.all([firstResult, secondResult]);
    expect(first._tag).toBe("Success");
    expect(second._tag).toBe("Success");
    if (first._tag === "Success" && second._tag === "Success") {
      expect(first.value).toBe("first");
      expect(second.value).toBe("second");
    }

    registry.dispose();
  });

  it("settles when its caller aborts a waiting query", async () => {
    const registry = AtomRegistry.make();
    const controller = new AbortController();
    const resultPromise = executeAtomQuery(registry, Atom.make(Effect.never), {
      reportDefect: false,
      signal: controller.signal,
    });

    controller.abort();

    const result = await resultPromise;
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(Cause.hasInterruptsOnly(result.cause)).toBe(true);
    }
    registry.dispose();
  });
});

describe("runtime command runner", () => {
  it("encodes custom command rejections as defects", async () => {
    const defect = new Error("custom command rejected");
    const registry = AtomRegistry.make();
    const result = await runAtomCommand(
      registry,
      {
        label: "test.rejected-command",
        run: () => Promise.reject(defect),
      },
      undefined,
      { reportDefect: false },
    );

    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(Cause.hasDies(result.cause)).toBe(true);
      expect(Cause.squash(result.cause)).toBe(defect);
    }
    registry.dispose();
  });

  it("settles generated command scheduler defects from direct callers", async () => {
    const defect = new Error("invalid command key");
    const runtime = Atom.runtime(Layer.empty);
    const command = createRuntimeCommand(runtime, {
      label: "test.invalid-key",
      concurrency: {
        mode: "serial",
        key: () => {
          throw defect;
        },
      },
      execute: () => Effect.void,
    });
    const registry = AtomRegistry.make();

    const result = await command.run(registry, undefined);
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(Cause.hasDies(result.cause)).toBe(true);
      expect(Cause.squash(result.cause)).toBe(defect);
    }
    registry.dispose();
  });

  it("correlates parallel invocation results", async () => {
    const firstLatch = Latch.makeUnsafe();
    const secondLatch = Latch.makeUnsafe();
    const runtime = Atom.runtime(Layer.empty);
    const command = createRuntimeCommand(runtime, {
      label: "test.parallel",
      execute: (id: "first" | "second") =>
        (id === "first" ? firstLatch : secondLatch).await.pipe(Effect.as(id)),
    });
    const registry = AtomRegistry.make();

    const first = command.run(registry, "first");
    const second = command.run(registry, "second");
    secondLatch.openUnsafe();
    firstLatch.openUnsafe();

    expect(await first).toMatchObject({ _tag: "Success", value: "first", waiting: false });
    expect(await second).toMatchObject({ _tag: "Success", value: "second", waiting: false });
    registry.dispose();
  });

  it("serializes commands that share a scheduler and lane", async () => {
    const firstLatch = Latch.makeUnsafe();
    const events: string[] = [];
    const runtime = Atom.runtime(Layer.empty);
    const scheduler = createAtomCommandScheduler();
    const concurrency = { mode: "serial" as const, key: () => "shared" };
    const firstCommand = createRuntimeCommand(runtime, {
      label: "test.first",
      scheduler,
      concurrency,
      execute: () =>
        Effect.sync(() => events.push("first:start")).pipe(
          Effect.andThen(firstLatch.await),
          Effect.tap(() => Effect.sync(() => events.push("first:end"))),
        ),
    });
    const secondCommand = createRuntimeCommand(runtime, {
      label: "test.second",
      scheduler,
      concurrency,
      execute: () => Effect.sync(() => events.push("second:start")),
    });
    const registry = AtomRegistry.make();

    const first = firstCommand.run(registry, undefined);
    const second = secondCommand.run(registry, undefined);
    await Promise.resolve();
    expect(events).toEqual(["first:start"]);

    firstLatch.openUnsafe();
    await Promise.all([first, second]);
    expect(events).toEqual(["first:start", "first:end", "second:start"]);
    registry.dispose();
  });

  it.effect("releases a shared scheduler lane before the outer command finishes", () =>
    Effect.gen(function* () {
      const handoffStarted = Latch.makeUnsafe();
      const handoffComplete = Latch.makeUnsafe();
      const resumeComplete = Latch.makeUnsafe();
      const runtime = Atom.runtime(Layer.empty);
      const scheduler = createAtomCommandScheduler();
      const concurrency = { mode: "serial" as const, key: () => "shared" };
      const updateCommand = createRuntimeCommand(runtime, {
        label: "test.update",
        execute: (_input: void, registry) =>
          scheduleAtomCommandEffect(
            registry,
            scheduler,
            concurrency,
            undefined,
            Effect.sync(() => handoffStarted.openUnsafe()).pipe(
              Effect.andThen(handoffComplete.await),
            ),
          ).pipe(Effect.andThen(resumeComplete.await)),
      });
      const configCommand = createRuntimeCommand(runtime, {
        label: "test.config",
        scheduler,
        concurrency,
        execute: () => Effect.succeed("configured"),
      });
      const registry = AtomRegistry.make();

      const update = updateCommand.run(registry, undefined);
      yield* handoffStarted.await;
      const config = configCommand.run(registry, undefined);
      handoffComplete.openUnsafe();

      expect(yield* Effect.promise(() => config)).toMatchObject({
        _tag: "Success",
        value: "configured",
        waiting: false,
      });
      resumeComplete.openUnsafe();
      expect(yield* Effect.promise(() => update)).toMatchObject({
        _tag: "Success",
        waiting: false,
      });
      registry.dispose();
    }),
  );

  it.effect("keeps an outer reconnect observer alive after a scheduled handoff returns", () =>
    Effect.gen(function* () {
      const commitStarting = yield* Deferred.make<void>();
      const observerArmed = yield* Deferred.make<void>();
      const reconnected = yield* Deferred.make<void>();
      const states = yield* Queue.unbounded<{ readonly phase: string }>();
      yield* Queue.offer(states, { phase: "connected" });
      const runtime = Atom.runtime(Layer.empty);
      const scheduler = createAtomCommandScheduler();
      const concurrency = { mode: "serial" as const, key: () => "shared" };
      const command = createRuntimeCommand(runtime, {
        label: "test.desktop-update-handoff",
        execute: (_input: void, registry) =>
          Effect.gen(function* () {
            yield* Deferred.await(commitStarting).pipe(
              Effect.andThen(
                Stream.fromQueue(states).pipe(
                  Stream.tap(() => Deferred.succeed(observerArmed, undefined)),
                  Stream.dropWhile((state) => state.phase === "connected"),
                  Stream.filter((state) => state.phase === "connected"),
                  Stream.runHead,
                ),
              ),
              Effect.andThen(Deferred.succeed(reconnected, undefined)),
              Effect.forkChild,
            );
            yield* scheduleAtomCommandEffect(
              registry,
              scheduler,
              concurrency,
              undefined,
              Deferred.succeed(commitStarting, undefined).pipe(
                Effect.andThen(Deferred.await(observerArmed)),
              ),
            );
            yield* Queue.offer(states, { phase: "backoff" });
            yield* Queue.offer(states, { phase: "connected" });
            yield* Deferred.await(reconnected);
          }),
      });
      const registry = AtomRegistry.make();

      expect(yield* Effect.promise(() => command.run(registry, undefined))).toMatchObject({
        _tag: "Success",
      });
      registry.dispose();
    }),
  );

  it("deduplicates single-flight commands by key", async () => {
    const latch = Latch.makeUnsafe();
    let executions = 0;
    const runtime = Atom.runtime(Layer.empty);
    const command = createRuntimeCommand(runtime, {
      label: "test.single-flight",
      concurrency: { mode: "singleFlight", key: (key: string) => key },
      execute: () =>
        Effect.sync(() => executions++).pipe(Effect.andThen(latch.await), Effect.as("done")),
    });
    const registry = AtomRegistry.make();

    const first = command.run(registry, "same");
    const second = command.run(registry, "same");
    latch.openUnsafe();

    expect(await first).toMatchObject({ _tag: "Success", value: "done", waiting: false });
    expect(await second).toMatchObject({ _tag: "Success", value: "done", waiting: false });
    expect(executions).toBe(1);
    registry.dispose();
  });

  it("coalesces pending latest-value commands without interrupting the active call", async () => {
    const firstLatch = Latch.makeUnsafe();
    const executed: number[] = [];
    const runtime = Atom.runtime(Layer.empty);
    const command = createRuntimeCommand(runtime, {
      label: "test.latest",
      concurrency: { mode: "latest", key: () => "shared" },
      execute: (value: number) =>
        Effect.sync(() => executed.push(value)).pipe(
          Effect.andThen(value === 1 ? firstLatch.await : Effect.void),
          Effect.as(value),
        ),
    });
    const registry = AtomRegistry.make();

    const first = command.run(registry, 1);
    await Promise.resolve();
    const second = command.run(registry, 2);
    const third = command.run(registry, 3);
    firstLatch.openUnsafe();

    expect(await first).toMatchObject({ _tag: "Success", value: 1, waiting: false });
    expect(await second).toMatchObject({ _tag: "Success", value: 3, waiting: false });
    expect(await third).toMatchObject({ _tag: "Success", value: 3, waiting: false });
    expect(executed).toEqual([1, 3]);
    registry.dispose();
  });
});

describe("a command whose connection drops", () => {
  const runCommand = (dropped: boolean) =>
    Effect.gen(function* () {
      const harness = yield* makeEnvironmentQueryHarness(Effect.void);
      const started = yield* Deferred.make<void>();
      const ended = yield* Deferred.make<never>();
      const command = createEnvironmentCommand(harness.runtime, {
        label: "test.drops",
        execute: () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(ended))),
      });
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const running = yield* Effect.promise(() =>
        command.run(registry, { environmentId: QUERY_ENVIRONMENT.environmentId, input: undefined }),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(started);
      // RPC ends every request of a closed socket as interrupted, before its session is replaced.
      yield* Deferred.interrupt(ended);
      if (dropped) yield* SubscriptionRef.set(harness.supervisorSession, Option.none());
      else yield* TestClock.adjust("2 seconds");
      return yield* Fiber.join(running);
    }).pipe(Effect.scoped);

  it.effect("fails, so the click is not lost without a word", () =>
    Effect.gen(function* () {
      const result = yield* runCommand(true);
      expect(isAtomCommandInterrupted(result)).toBe(false);
      expect(result._tag === "Failure" && gotNoAnswer(squashAtomCommandFailure(result))).toBe(true);
    }),
  );

  it.effect("stays silent about a command its caller gave up on", () =>
    Effect.gen(function* () {
      expect(isAtomCommandInterrupted(yield* runCommand(false))).toBe(true);
    }),
  );
});

describe("persisted environment queries", () => {
  it.effect(
    "restores cached data in a new registry while offline, then refreshes on reconnect",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let saved = Option.none<string>();
          const persistence: QueryPersistence<string> = {
            load: () => Effect.sync(() => saved),
            save: (_environmentId, _key, value) =>
              Effect.sync(() => {
                saved = Option.some(value);
              }),
          };
          const first = yield* makeEnvironmentQueryHarness(Effect.succeed("first"), {
            persistence,
          });
          const firstRegistry = yield* mountEnvironmentQuery(first.atom);
          expect(yield* readEnvironmentQuery(firstRegistry, first.atom)).toBe("first");
          expect(saved).toEqual(Option.some("first"));

          const restarted = yield* makeEnvironmentQueryHarness(Effect.succeed("updated"), {
            persistence,
            initialState: queryConnectionState({ phase: "offline", network: "offline" }),
          });
          const registry = yield* mountEnvironmentQuery(restarted.atom);
          expect(yield* readEnvironmentQuery(registry, restarted.atom)).toBe("first");
          yield* SubscriptionRef.set(restarted.supervisorState, queryConnectionState());
          yield* Effect.yieldNow;
          expect(yield* readEnvironmentQuery(registry, restarted.atom)).toBe("updated");
          expect(saved).toEqual(Option.some("updated"));
        }),
      ),
  );

  it.effect("keeps cached content available when revalidation fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.fail(new TestQueryError({ message: "failed" })),
          {
            persistence: { load: () => Effect.succeedSome("cached"), save: () => Effect.void },
          },
        );
        const registry = yield* mountEnvironmentQuery(harness.atom);
        yield* Effect.result(readEnvironmentQuery(registry, harness.atom));
        expect(Option.getOrNull(AsyncResult.value(registry.get(harness.atom)))).toBe("cached");
      }),
    ),
  );

  it.effect("keeps cached content of a second page when revalidation fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.fail(new TestQueryError({ message: "failed" })),
          {
            persistence: { load: () => Effect.succeedSome("cached"), save: () => Effect.void },
          },
        );
        // The page before it already follows the connection, so this one asks right away.
        const registry = yield* mountEnvironmentQuery(harness.atom);
        yield* Effect.result(readEnvironmentQuery(registry, harness.atom));
        const second = harness.atomOf("second page");
        yield* Effect.acquireRelease(
          Effect.sync(() => registry.mount(second)),
          (unmount) => Effect.sync(unmount),
        );
        const answer = yield* Effect.result(readEnvironmentQuery(registry, second));
        expect(answer._tag).toBe("Failure");
        expect(Option.getOrNull(AsyncResult.value(registry.get(second)))).toBe("cached");
      }),
    ),
  );

  it.effect("shows persisted data before a live request finishes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const response = yield* Deferred.make<string>();
        const seeded = yield* Deferred.make<void>();
        const refreshed = yield* Deferred.make<void>();
        const harness = yield* makeEnvironmentQueryHarness(Deferred.await(response), {
          persistence: {
            load: () => Effect.succeedSome("cached"),
            save: () => Effect.void,
          },
        });
        const registry = yield* mountEnvironmentQuery(harness.atom);
        const unsubscribe = registry.subscribe(
          harness.atom,
          (value) => {
            if (Option.getOrNull(AsyncResult.value(value)) === "cached")
              Deferred.doneUnsafe(seeded, Exit.void);
            if (Option.getOrNull(AsyncResult.value(value)) === "fresh")
              Deferred.doneUnsafe(refreshed, Exit.void);
          },
          { immediate: true },
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        yield* Deferred.await(seeded);
        expect(Option.getOrNull(AsyncResult.value(registry.get(harness.atom)))).toBe("cached");
        yield* Deferred.succeed(response, "fresh");
        yield* Deferred.await(refreshed);
        expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe("fresh");
      }),
    ),
  );
});

describe("mobile heavy feed lifetime", () => {
  it.effect("releases terminal and device feeds when their last reader leaves", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Queue.unbounded<void>();
        const stopped = yield* Queue.unbounded<void>();
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          followStream: () =>
            Stream.fromEffect(Queue.offer(started, undefined)).pipe(
              Stream.concat(Stream.never),
              Stream.ensuring(Queue.offer(stopped, undefined)),
            ),
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        );
        const terminals = createTerminalEnvironmentAtoms(runtime, { streamIdleTtlMs: 0 });
        const devices = createDeviceEnvironmentAtoms(runtime, { streamIdleTtlMs: 0 });
        const target = {
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input: { threadId: ThreadId.make("thread"), terminalId: "main" },
        };
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const feeds: ReadonlyArray<Atom.Atom<unknown>> = [
          terminals.attach(target),
          terminals.observe(target),
          terminals.events({ environmentId: target.environmentId, input: {} }),
          devices.state({ environmentId: target.environmentId, input: {} }),
        ];
        for (const feed of feeds) {
          const unmount = registry.mount(feed);
          yield* Queue.take(started);
          unmount();
          yield* Queue.take(stopped);
        }
      }),
    ),
  );
});

describe("reconnect revalidation", () => {
  it.effect(
    "reuses fresh values across reconnect when revalidateOnReconnect is 'stale' and refreshes on expiry",
    () =>
      Effect.gen(function* () {
        let shownByServer = "old total";
        let reads = 0;
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => {
            reads += 1;
            return shownByServer;
          }),
          { staleTimeMs: 60_000, revalidateOnReconnect: "stale" },
        );
        const registry = yield* mountEnvironmentQuery(harness.atom);
        const result = AtomRegistry.getResult(registry, harness.atom, { suspendOnWaiting: true });
        expect(yield* result).toBe("old total");
        expect(reads).toBe(1);

        yield* TestClock.adjust("10 seconds");
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ phase: "connecting", stage: "preparing" }),
        );
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ phase: "connecting", stage: "opening" }),
        );
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ phase: "connecting", stage: "synchronizing" }),
        );
        yield* Effect.yieldNow;
        shownByServer = "current total";
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ generation: 2 }),
        );
        yield* Effect.yieldNow;
        expect(yield* result).toBe("old total");
        expect(reads).toBe(1);

        // Repeated reconnects inside the same freshness window schedule only one expiry refresh.
        yield* TestClock.adjust("10 seconds");
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ phase: "connecting", stage: "opening" }),
        );
        yield* Effect.yieldNow;
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ generation: 3 }),
        );
        yield* Effect.yieldNow;
        expect(reads).toBe(1);

        yield* TestClock.adjust("10 minutes");
        expect(yield* result).toBe("current total");
        expect(reads).toBe(2);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("closing the last view cancels the deferred stale refresh while retaining cache", () =>
    Effect.gen(function* () {
      let reads = 0;
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.sync(() => {
          reads += 1;
          return reads;
        }),
        { staleTimeMs: 60_000, revalidateOnReconnect: "stale" },
      );
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const unmount = registry.mount(harness.atom);
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(1);

      yield* TestClock.adjust("10 seconds");
      yield* SubscriptionRef.set(
        harness.supervisorState,
        queryConnectionState({ phase: "connecting", stage: "opening" }),
      );
      yield* Effect.yieldNow;
      yield* SubscriptionRef.set(harness.supervisorState, queryConnectionState({ generation: 2 }));
      yield* Effect.yieldNow;
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(1);

      unmount();
      yield* TestClock.adjust("51 seconds");
      expect(reads).toBe(1);

      // Remounting after expiry refreshes on view mount.
      const remount = registry.mount(harness.atom);
      yield* Effect.yieldNow;
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(2);
      remount();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect.each(["stale", "never"] as const)(
    "an explicit refresh during reconnect survives (%s)",
    (mode) =>
      Effect.gen(function* () {
        let reads = 0;
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => {
            reads += 1;
            return reads;
          }),
          { staleTimeMs: 60_000, revalidateOnReconnect: mode },
        );
        const registry = yield* mountEnvironmentQuery(harness.atom);
        expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(1);

        yield* TestClock.adjust("5 seconds");
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ phase: "connecting", stage: "opening" }),
        );
        yield* Effect.yieldNow;

        registry.refresh(harness.atom);
        yield* Effect.yieldNow;

        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ generation: 2 }),
        );
        yield* Effect.yieldNow;
        expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(2);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("connected explicit refresh supersedes the reconnect expiry timer", () =>
    Effect.gen(function* () {
      let reads = 0;
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.sync(() => {
          reads += 1;
          return reads;
        }),
        { staleTimeMs: 60_000, revalidateOnReconnect: "stale" },
      );
      const registry = yield* mountEnvironmentQuery(harness.atom);
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(1);

      yield* TestClock.adjust("10 seconds");
      yield* SubscriptionRef.set(
        harness.supervisorState,
        queryConnectionState({ phase: "connecting", stage: "opening" }),
      );
      yield* Effect.yieldNow;
      yield* SubscriptionRef.set(harness.supervisorState, queryConnectionState({ generation: 2 }));
      yield* Effect.yieldNow;
      expect(reads).toBe(1);

      yield* TestClock.adjust("10 seconds");
      registry.refresh(harness.atom);
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(2);

      // Original 60s expiry at t=60s was superseded by the manual refresh at t=20s.
      yield* TestClock.adjust("45 seconds");
      expect(reads).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "retries on reconnect when revalidateOnReconnect is 'never' if a fetch was interrupted or failed",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        let reads = 0;
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.suspend(() => {
            reads += 1;
            if (reads === 1) {
              return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
            }
            if (reads === 2) {
              return Effect.fail(new TestQueryError({ message: "boom" }));
            }
            return Effect.succeed("settled");
          }),
          { revalidateOnReconnect: "never" },
        );
        const registry = yield* mountEnvironmentQuery(harness.atom);
        yield* Deferred.await(started);

        // Drop mid-flight, reconnect -> retries (#2 fails).
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ phase: "connecting", stage: "opening" }),
        );
        yield* Effect.yieldNow;
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ generation: 2 }),
        );
        const failed = yield* AtomRegistry.getResult(registry, harness.atom, {
          suspendOnWaiting: true,
        }).pipe(Effect.exit);
        expect(Exit.isFailure(failed)).toBe(true);
        expect(reads).toBe(2);

        // Drop after failure, reconnect -> retries (#3 succeeds).
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ phase: "connecting", stage: "opening" }),
        );
        yield* Effect.yieldNow;
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ generation: 3 }),
        );
        expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe("settled");
        expect(reads).toBe(3);

        // Drop after settled success, reconnect -> reuses without fetching.
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ phase: "connecting", stage: "opening" }),
        );
        yield* Effect.yieldNow;
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ generation: 4 }),
        );
        expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe("settled");
        expect(reads).toBe(3);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "does not extend a mounted query past its freshness window when the wall clock jumps backward",
    () =>
      Effect.gen(function* () {
        const underlying = yield* Clock.Clock;
        let offsetMs = 0;
        const clock = {
          ...underlying,
          currentTimeMillisUnsafe: () => underlying.currentTimeMillisUnsafe() + offsetMs,
          currentTimeMillis: underlying.currentTimeMillis.pipe(Effect.map((now) => now + offsetMs)),
          sleep: underlying.sleep,
        } satisfies Clock.Clock;
        let reads = 0;
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => ++reads),
          {
            staleTimeMs: 60_000,
            revalidateOnReconnect: "stale",
          },
        ).pipe(Effect.provideService(Clock.Clock, clock));
        const registry = yield* mountEnvironmentQuery(harness.atom);
        expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(1);
        yield* TestClock.adjust("10 seconds");
        offsetMs = -120_000;
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ phase: "connecting", stage: "opening" }),
        );
        yield* Effect.yieldNow;
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ generation: 2 }),
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust("51 seconds");
        expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(2);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
});
