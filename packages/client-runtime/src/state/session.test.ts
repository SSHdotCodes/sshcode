import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { EnvironmentId, type AuthSessionState, type ServerConfig } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import type { ConnectionOwnerAccess } from "../connection/presentation.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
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

const makeHarness = Effect.fn("TestSessionState.makeHarness")(function* (
  reply: (requestNumber: number) => Promise<Response>,
) {
  let requestCount = 0;
  const transport = yield* SubscriptionRef.make(Option.some(rpcSession()));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: transport,
    prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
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
  const results = yield* Queue.unbounded<AsyncResult.AsyncResult<AuthSessionState, unknown>>();
  const atom = createEnvironmentSessionAtoms(runtime).sessionStateAtom(TARGET.environmentId);
  const unsubscribe = registry.subscribe(atom, (result) => Queue.offerUnsafe(results, result), {
    immediate: true,
  });
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
  const nextSettled = Effect.fn("TestSessionState.nextSettled")(function* () {
    for (;;) {
      const result = yield* Queue.take(results);
      if (!result.waiting && result._tag !== "Initial") return result;
    }
  });
  return { transport, nextSettled, requestCount: () => requestCount };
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

      yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));
      const networkFailure = yield* harness.nextSettled();
      expect(networkFailure._tag).toBe("Failure");
      expect(sessionDeniesScope(networkFailure, "orchestration:operate")).toBe(false);

      yield* SubscriptionRef.set(harness.transport, Option.some(rpcSession()));
      expect(sessionDeniesScope(yield* harness.nextSettled(), "orchestration:read")).toBe(true);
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
