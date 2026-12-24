import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { EnvironmentId, type AuthSessionState, type ServerConfig } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  PrimaryConnectionTarget,
  type PreparedConnection,
  RelayConnectionTarget,
} from "../connection/model.ts";
import type { ConnectionOwnerAccess } from "../connection/presentation.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { setManagedRelaySession } from "../relay/managedRelayState.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createEnvironmentSessionAtoms,
  sessionDeniesScope,
  sessionLookupFailed,
} from "./session.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const RELAY_TARGET = new RelayConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
});
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: "https://environment.example.test",
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
  target: TARGET,
};
const SESSION = {
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "t3_session",
  },
  scopes: ["orchestration:read"],
} satisfies AuthSessionState;

const rpcSession = (): RpcSession => ({ closed: Effect.never }) as unknown as RpcSession;

/** A connection state nobody has heard yet: it is out with the first `SubscriptionRef.set`. */
const unheardState = Effect.gen(function* () {
  const state = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
  const pubsub = yield* PubSub.unbounded<typeof AVAILABLE_CONNECTION_STATE>({ replay: 1 });
  return Object.assign(state, { pubsub });
});

const makeHarness = Effect.fn("TestSessionState.makeHarness")(function* (
  reply: (requestNumber: number) => Promise<Response>,
  connection: PreparedConnection = PREPARED,
  prepare: (registry: AtomRegistry.AtomRegistry) => void = () => {},
  firstState?: Effect.Success<typeof unheardState>,
) {
  let requestCount = 0;
  const transport = yield* SubscriptionRef.make<Option.Option<RpcSession>>(
    Option.some(rpcSession()),
  );
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
    Option.some(connection),
  );
  const state = firstState ?? (yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE));
  const makeSupervisor = (state: Effect.Success<typeof unheardState>) =>
    EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: TARGET,
      state,
      session: transport,
      prepared,
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const supervisor = yield* SubscriptionRef.make(makeSupervisor(state));
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) =>
    SubscriptionRef.changes(supervisor).pipe(
      Stream.switchMap((current) =>
        Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, current),
      ),
    );
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        EnvironmentRegistry.EnvironmentRegistry.of({
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
      RpcHttp.layerRemoteHttpClient(async () => reply(++requestCount)),
      // The test's clock, so the retry wait moves with `TestClock.adjust`.
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
    ),
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  prepare(registry);
  const results = yield* Queue.unbounded<AsyncResult.AsyncResult<AuthSessionState, unknown>>();
  const atom = createEnvironmentSessionAtoms(runtime).sessionStateAtom(TARGET.environmentId);
  const shown: Array<string> = [];
  const unsubscribe = registry.subscribe(
    atom,
    (result) => {
      shown.push(result._tag);
      Queue.offerUnsafe(results, result);
    },
    { immediate: true },
  );
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
  const nextSettled = Effect.fn("TestSessionState.nextSettled")(function* () {
    for (;;) {
      const result = yield* Queue.take(results);
      if (!result.waiting && result._tag !== "Initial") return result;
    }
  });
  /** The first result that is, or is no longer, the host's answer. */
  const until = Effect.fn("TestSessionState.until")(function* (
    tag: AsyncResult.AsyncResult<unknown>["_tag"],
    settled = false,
  ) {
    let result: AsyncResult.AsyncResult<AuthSessionState, unknown> = registry.get(atom);
    const wanted = () => result._tag === tag && !(settled && result.waiting);
    while (!wanted()) result = yield* Queue.take(results);
    return result;
  });
  return {
    registry,
    transport,
    prepared,
    state,
    pairAgain: (next = state) => SubscriptionRef.set(supervisor, makeSupervisor(next)),
    now: () => registry.get(atom),
    until,
    shown,
    nextSettled,
    requestCount: () => requestCount,
  };
});

const unreachable = () => Promise.reject(new TypeError("Network request failed"));

describe("environment session state", () => {
  // "Cannot control" must reflect the host's answer, not a lookup still pending or lost on the network.
  it.effect("denies a scope only once the host has answered without it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness((requestNumber) => {
        if (requestNumber === 1) return Promise.resolve(Response.json(SESSION));
        if (requestNumber === 2) return unreachable();
        return Promise.resolve(new Response(null, { status: 401 }));
      });
      expect(sessionDeniesScope(AsyncResult.initial(), "orchestration:read")).toBe(false);

      const answered = yield* harness.nextSettled();
      expect(sessionDeniesScope(answered, "orchestration:read")).toBe(false);
      expect(sessionDeniesScope(answered, "orchestration:operate")).toBe(true);

      // Asking again and not getting through leaves the answer as it was.
      yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));
      const networkFailure = yield* harness.nextSettled();
      expect(networkFailure).toMatchObject({ _tag: "Success", value: SESSION });
      expect(sessionLookupFailed(networkFailure)).toBe(false);

      yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));
      expect(sessionDeniesScope(yield* harness.nextSettled(), "orchestration:read")).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps the last answer while asking again fails, and takes the next one", () =>
    Effect.gen(function* () {
      const operator = { ...SESSION, scopes: ["orchestration:read", "orchestration:operate"] };
      const harness = yield* makeHarness((requestNumber) => {
        if (requestNumber === 1) return Promise.resolve(Response.json(operator));
        if (requestNumber === 2) return unreachable();
        // Never answers, so this one ends at the lookup's own time limit.
        if (requestNumber === 3) return new Promise(() => {});
        return Promise.resolve(Response.json(SESSION));
      });
      expect(yield* harness.nextSettled()).toMatchObject({ _tag: "Success", value: operator });

      // Out of reach, then back on a network that is too weak for the question.
      yield* SubscriptionRef.set(harness.transport, Option.none());
      expect(harness.now()).toMatchObject({ _tag: "Success", value: operator });
      yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));
      expect(yield* harness.nextSettled()).toMatchObject({ _tag: "Success", value: operator });
      yield* TestClock.adjust("2 seconds");
      yield* TestClock.adjust("6 seconds");
      expect(yield* harness.nextSettled()).toMatchObject({ _tag: "Success", value: operator });
      expect(harness.requestCount()).toBe(3);

      yield* TestClock.adjust("4 seconds");
      expect(yield* harness.nextSettled()).toMatchObject({ _tag: "Success", value: SESSION });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not bring an answer back after the host said no", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness((requestNumber) => {
        if (requestNumber === 1) return Promise.resolve(Response.json(SESSION));
        if (requestNumber === 2) return Promise.resolve(new Response(null, { status: 401 }));
        return unreachable();
      });
      expect((yield* harness.nextSettled())._tag).toBe("Success");
      for (const refused of [true, false]) {
        yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));
        const settled = yield* harness.nextSettled();
        expect(settled._tag).toBe("Failure");
        expect(Option.isNone(AsyncResult.value(settled))).toBe(true);
        expect(sessionDeniesScope(settled, "orchestration:read")).toBe(refused);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("drops the answer at once when the host turns this device away", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(() => Promise.resolve(Response.json(SESSION)));
      yield* harness.nextSettled();
      yield* SubscriptionRef.set(harness.transport, Option.none());
      yield* SubscriptionRef.set(harness.state, {
        ...AVAILABLE_CONNECTION_STATE,
        phase: "blocked",
        lastFailure: new ConnectionBlockedError({ reason: "authentication", detail: "Removed." }),
      });
      yield* harness.until("Initial");
      expect(harness.requestCount()).toBe(1);
    }),
  );

  it.effect("drops the answer at once when the computer is paired again", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness((requestNumber) =>
        requestNumber === 1 ? Promise.resolve(Response.json(SESSION)) : unreachable(),
      );
      yield* harness.nextSettled();
      yield* harness.pairAgain();
      yield* harness.until("Initial");
      yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));
      expect((yield* harness.nextSettled())._tag).toBe("Failure");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps an answer that is here before the connection state of its login", () =>
    Effect.gen(function* () {
      const operator = { ...SESSION, scopes: ["orchestration:read", "orchestration:operate"] };
      const connected = { ...AVAILABLE_CONNECTION_STATE, phase: "connected" as const };
      const first = yield* unheardState;
      const harness = yield* makeHarness(
        (requestNumber) => Promise.resolve(Response.json(requestNumber < 3 ? SESSION : operator)),
        PREPARED,
        () => {},
        first,
      );
      expect(yield* harness.nextSettled()).toMatchObject({ _tag: "Success", value: SESSION });
      const shown = harness.shown.length;
      yield* SubscriptionRef.set(first, connected);
      yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));
      expect(yield* harness.nextSettled()).toMatchObject({ _tag: "Success", value: SESSION });
      expect(new Set(harness.shown.slice(shown))).toEqual(new Set(["Success"]));

      // Paired again: the new login's answer waits for the new login.
      const second = yield* unheardState;
      yield* harness.pairAgain(second);
      yield* harness.until("Initial", true);
      expect(harness.requestCount()).toBe(3);
      yield* SubscriptionRef.set(second, connected);
      expect(yield* harness.until("Success")).toMatchObject({ value: operator });
      expect(harness.requestCount()).toBe(3);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("ends a T3 Connect answer with its account, and a direct one stays", () =>
    Effect.gen(function* () {
      const signIn = (registry: AtomRegistry.AtomRegistry, accountId: string | null) =>
        setManagedRelaySession(
          registry,
          accountId === null ? null : { accountId, readClerkToken: async () => null },
        );
      const harness = yield* makeHarness((requestNumber) =>
        requestNumber === 1 ? Promise.resolve(Response.json(SESSION)) : unreachable(),
      );
      signIn(harness.registry, "mine");
      expect((yield* harness.nextSettled())._tag).toBe("Success");
      signIn(harness.registry, null);
      expect(harness.now()._tag).toBe("Success");

      for (const next of ["another", null]) {
        const connect = yield* makeHarness(
          (requestNumber) =>
            requestNumber === 1 ? Promise.resolve(Response.json(SESSION)) : unreachable(),
          { ...PREPARED, target: RELAY_TARGET },
          (registry) => signIn(registry, "mine"),
        );
        expect((yield* connect.nextSettled())._tag).toBe("Success");
        signIn(connect.registry, next);
        expect(connect.now()._tag).not.toBe("Success");
        expect(Option.isNone(AsyncResult.value(connect.now()))).toBe(true);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );

  // A connected chat with its controls disabled and nothing said is the bug: 12-03, a phone on
  // its T3 Connect route only, whose lookup could not be answered and kept failing.
  it.effect("says the lookup failed when the host gave no answer, not when it said no", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness((requestNumber) => {
        if (requestNumber === 1) return unreachable();
        // An older host asked inside an encrypted connection has no such route.
        if (requestNumber === 2) return Promise.resolve(new Response(null, { status: 404 }));
        if (requestNumber === 3) return Promise.resolve(new Response(null, { status: 401 }));
        return Promise.resolve(Response.json(SESSION));
      });
      expect(sessionLookupFailed(AsyncResult.initial())).toBe(false);
      expect(sessionLookupFailed(yield* harness.nextSettled())).toBe(true);
      for (const expected of [true, false, false]) {
        yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));
        const settled = yield* harness.nextSettled();
        expect(sessionLookupFailed(settled)).toBe(expected);
        // The two never hold together: a refusal is the host's answer.
        expect(
          sessionLookupFailed(settled) && sessionDeniesScope(settled, "orchestration:read"),
        ).toBe(false);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("cancels permission retries while disconnected and fetches on recovery", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness((requestNumber) =>
        requestNumber === 1 ? unreachable() : Promise.resolve(Response.json(SESSION)),
      );
      expect((yield* harness.nextSettled())._tag).toBe("Failure");
      yield* SubscriptionRef.set(harness.transport, Option.none());
      yield* TestClock.adjust("1 minute");
      expect(harness.requestCount()).toBe(1);
      yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));
      expect(yield* harness.nextSettled()).toMatchObject({ _tag: "Success", value: SESSION });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not retry an answered permissions rejection", () =>
    Effect.gen(function* () {
      const rejected = { ...SESSION, authenticated: false, scopes: [] };
      const harness = yield* makeHarness(() => Promise.resolve(Response.json(rejected)));
      expect(yield* harness.nextSettled()).toMatchObject({ _tag: "Success", value: rejected });
      yield* TestClock.adjust("2 minutes");
      expect(harness.requestCount()).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("fetches permissions again when the connection is re-established", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness((requestNumber) =>
        requestNumber === 1 ? unreachable() : Promise.resolve(Response.json(SESSION)),
      );
      expect((yield* harness.nextSettled())._tag).toBe("Failure");

      yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));

      expect(yield* harness.nextSettled()).toMatchObject({ _tag: "Success", value: SESSION });
    }),
  );

  it.effect("retries a failed permission check with backoff that restarts per connection", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness((requestNumber) =>
        requestNumber <= 3 ? unreachable() : Promise.resolve(Response.json(SESSION)),
      );
      expect((yield* harness.nextSettled())._tag).toBe("Failure");

      yield* TestClock.adjust("2 seconds");
      expect((yield* harness.nextSettled())._tag).toBe("Failure");

      yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));
      expect((yield* harness.nextSettled())._tag).toBe("Failure");

      yield* TestClock.adjust("2 seconds");
      expect(yield* harness.nextSettled()).toMatchObject({ _tag: "Success", value: SESSION });
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe("environment owner access", () => {
  // 12-19: a phone signed in with T3 Connect was shown no way to add itself. The answer is the
  // live session's own config and login; a cached config may be another connection's.
  it.effect("follows the live session's own answer and login", () =>
    Effect.gen(function* () {
      const transport = yield* SubscriptionRef.make(Option.none<RpcSession>());
      const prepared = yield* SubscriptionRef.make(Option.none<PreparedConnection>());
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: transport,
        prepared,
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
        _environmentId,
        stream,
      ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const runtime = Atom.runtime(
        Layer.succeed(
          EnvironmentRegistry.EnvironmentRegistry,
          EnvironmentRegistry.EnvironmentRegistry.of({
            followStream,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        ),
      );
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      const values = yield* Queue.unbounded<ConnectionOwnerAccess>();
      const unsubscribe = registry.subscribe(
        createEnvironmentSessionAtoms(runtime).ownerAccessAtom(TARGET.environmentId),
        (value) => Queue.offerUnsafe(values, value),
        { immediate: true },
      );
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      const settlesOn = Effect.fn("TestOwnerAccess.settlesOn")(function* (
        expected: ConnectionOwnerAccess,
      ) {
        while ((yield* Queue.take(values)) !== expected);
      });
      const connect = (directOwnerConnection: boolean | undefined, login: PreparedConnection) =>
        Effect.andThen(
          SubscriptionRef.set(prepared, Option.some(login)),
          SubscriptionRef.set(
            transport,
            Option.some({
              closed: Effect.never,
              initialConfig: Effect.succeed({
                environment: {
                  capabilities:
                    directOwnerConnection === undefined ? {} : { directOwnerConnection },
                },
              } as ServerConfig),
            } as unknown as RpcSession),
          ),
        );
      const t3Connect: PreparedConnection = {
        ...PREPARED,
        httpAuthorization: { _tag: "Dpop", accessToken: "access", expiresAtEpochMs: 1 },
      };

      yield* settlesOn("unknown");
      // A server without the flag does not hide the way in.
      yield* connect(undefined, t3Connect);
      yield* settlesOn("t3-connect");
      // Added on the Mac: its next connection says owner.
      yield* connect(true, t3Connect);
      yield* settlesOn("owner");
      // Disconnected: the last connection's yes is not kept.
      yield* SubscriptionRef.set(transport, Option.none());
      yield* SubscriptionRef.set(prepared, Option.none());
      yield* settlesOn("unknown");
      yield* connect(false, PREPARED);
      yield* settlesOn("not-owner");
    }),
  );
});
