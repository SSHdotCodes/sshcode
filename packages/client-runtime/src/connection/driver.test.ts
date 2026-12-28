import type { EncryptedStream } from "@t3tools/shared/e2e/streams";
import { pseudoOrigin, pseudoOriginLabel } from "@t3tools/shared/e2e/client/pseudoOrigin";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { makeEnvironmentFetch } from "../e2e/fetch.ts";
import { makeE2eSessionRegistry, type E2eSessionHandle } from "../e2e/registry.ts";
import * as Deferred from "effect/Deferred";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import * as Ref from "effect/Ref";
import type { PreparedConnection } from "./model.ts";
import * as TestClock from "effect/testing/TestClock";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import * as ConnectionResolver from "./resolver.ts";
import * as E2eClient from "../e2e/client.ts";
import {
  FAKE_ENROLLED_AT,
  fakeMacPrimitives,
  memoryTrust,
  realClock,
} from "../e2e/fakeMac.test-fixtures.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import { RecentEnvironmentDescriptors } from "../environment/descriptor.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RpcHttp from "../rpc/http.ts";
import { WEB_CONNECTION_TIMINGS } from "./timings.ts";
import { NetworkTiming, RequestProgress } from "./networkTiming.ts";
import * as RpcSession from "../rpc/session.ts";
import { connectOverRoutes, type EnvironmentConnectionLease, type RouteCheck } from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  RelayConnectionTarget,
} from "./model.ts";

const routes = ["lan", "tailnet"].map((connectionId): ConnectionRoute => ({
  target: new BearerConnectionTarget({
    environmentId: EnvironmentId.make("desk"),
    label: "Desk",
    connectionId,
  }),
  profile: Option.none(),
}));
const entry: ConnectionCatalogEntry = {
  ...routes[0]!,
  enabled: true,
  alternateRoutes: [routes[1]!],
};
const lease = {} as EnvironmentConnectionLease;
const routeId = (route: ConnectionRoute) =>
  route.target._tag === "BearerConnectionTarget" ? route.target.connectionId : "other";

describe("connectOverRoutes", () => {
  it.effect("renews a ready DPoP connection only while its lease is open", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<{
        expectedEnvironmentId: EnvironmentId;
        expiresAtEpochMs: number;
      }>();
      const stopped = yield* Deferred.make<void>();
      const prepared = {
        target: entry.target,
        environmentId: entry.target.environmentId,
        httpAuthorization: { _tag: "Dpop", accessToken: "token", expiresAtEpochMs: 3_600_000 },
      } as PreparedConnection;
      yield* Effect.gen(function* () {
        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
                authorizeBearer: () => Effect.die("unused"),
                authorizeDpop: () => Effect.die("unused"),
                authorizeDpopHttp: () => Effect.die("unused"),
                renewDpopBeforeExpiry: (input) =>
                  Deferred.succeed(started, input).pipe(
                    Effect.andThen(Effect.never),
                    Effect.ensuring(Deferred.succeed(stopped, undefined)),
                  ),
              }),
              Layer.succeed(ConnectionResolver.ConnectionResolver, {
                prepare: () => Effect.succeed(prepared),
                prepareForUpdate: () => Effect.die("unused"),
              }),
              Layer.succeed(RpcSession.RpcSessionFactory, {
                connect: () =>
                  Effect.succeed({
                    client: {} as WsRpcProtocolClient,
                    initialConfig: Effect.never,
                    subscribeServerConfig: () => Stream.never,
                    probe: Effect.void,
                    closed: Effect.never,
                    ready: Effect.void,
                  }),
              }),
              RpcHttp.layerRemoteHttpClient(fetch),
            ),
          ),
        );
        yield* driver.connect({ ...entry, alternateRoutes: [] }, () => Effect.void);
        expect(yield* Deferred.isDone(started)).toBe(true);
        expect(yield* Deferred.await(started)).toEqual({
          expectedEnvironmentId: entry.target.environmentId,
          expiresAtEpochMs: 3_600_000,
        });
      }).pipe(Effect.scoped);
      expect(yield* Deferred.isDone(stopped)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { waitMs: 1_000, prepares: 1, scenario: "connects over a route authorized ahead once" },
    {
      waitMs: 10_001,
      prepares: 2,
      scenario: "authorizes again once a route prepared ahead is stale",
    },
  ])("$scenario", ({ waitMs, prepares }) =>
    Effect.gen(function* () {
      let prepareCount = 0;
      const single = { ...entry, alternateRoutes: [] };
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              authorizeDpop: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.die("unused"),
            }),
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: () =>
                Effect.sync(() => {
                  prepareCount++;
                  return {
                    target: entry.target,
                    environmentId: entry.target.environmentId,
                    httpAuthorization: null,
                  } as PreparedConnection;
                }),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: () =>
                Effect.succeed({
                  client: {} as WsRpcProtocolClient,
                  initialConfig: Effect.never,
                  subscribeServerConfig: () => Stream.never,
                  probe: Effect.void,
                  closed: Effect.never,
                  ready: Effect.void,
                }),
            }),
            RpcHttp.layerRemoteHttpClient(fetch),
          ),
        ),
      );
      // A long resume starts the route's authorization while it probes the socket.
      yield* driver.prepareAhead!(single, routes[0]!);
      yield* TestClock.adjust(waitMs);
      yield* driver.connect(single, () => Effect.void);
      expect(prepareCount).toBe(prepares);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("does not reuse a relay route prepared ahead for another environment", () =>
    Effect.gen(function* () {
      const environmentA = EnvironmentId.make("desk-a");
      const environmentB = EnvironmentId.make("desk-b");
      const makeRelayEntry = (environmentId: EnvironmentId): ConnectionCatalogEntry => ({
        target: new RelayConnectionTarget({ environmentId, label: "Desk" }),
        profile: Option.none(),
        enabled: true,
        alternateRoutes: [],
      });
      const entryA = makeRelayEntry(environmentA);
      const entryB = makeRelayEntry(environmentB);
      const connectedEnvironmentIds: Array<EnvironmentId> = [];
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              authorizeDpop: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.die("unused"),
            }),
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: (preparedEntry) =>
                Effect.succeed({
                  target: preparedEntry.target,
                  environmentId: preparedEntry.target.environmentId,
                  httpAuthorization: null,
                } as PreparedConnection),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: (prepared) =>
                Effect.sync(() => {
                  connectedEnvironmentIds.push(prepared.environmentId);
                  return {
                    client: {} as WsRpcProtocolClient,
                    initialConfig: Effect.never,
                    subscribeServerConfig: () => Stream.never,
                    probe: Effect.void,
                    closed: Effect.never,
                    ready: Effect.void,
                  };
                }),
            }),
            RpcHttp.layerRemoteHttpClient(fetch),
          ),
        ),
      );

      yield* driver.prepareAhead!(entryA, {
        target: entryA.target,
        profile: entryA.profile,
      });
      yield* Effect.yieldNow;
      yield* driver.connect(entryB, () => Effect.void);

      expect(connectedEnvironmentIds).toEqual([environmentB]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { updated: false, scenario: "reuses prepared authorization on the same route" },
    { updated: true, scenario: "prepares again when the saved socket address changes" },
  ])("$scenario", ({ updated }) =>
    Effect.gen(function* () {
      const lanUrl = "http://192.168.1.20:3773";
      const profile = (wsBaseUrl: string) =>
        Option.some(
          new BearerConnectionProfile({
            connectionId: "lan",
            environmentId: entry.target.environmentId,
            label: "Mac",
            httpBaseUrl: lanUrl,
            wsBaseUrl,
          }),
        );
      const originalWsUrl = "ws://192.168.1.20:3773";
      const multi: ConnectionCatalogEntry = {
        ...entry,
        profile: profile(originalWsUrl),
        alternateRoutes: [
          {
            target: new RelayConnectionTarget({
              environmentId: entry.target.environmentId,
              label: "Mac",
            }),
            profile: Option.none(),
          },
        ],
      };
      let prepareCount = 0;
      let fetchCount = 0;
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              authorizeDpop: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.die("unexpected renewal"),
            }),
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: (preparedEntry) =>
                Effect.sync(() => {
                  prepareCount += 1;
                  const routeProfile = Option.getOrUndefined(preparedEntry.profile);
                  return {
                    target: preparedEntry.target,
                    environmentId: preparedEntry.target.environmentId,
                    httpBaseUrl: lanUrl,
                    socketUrl:
                      routeProfile?._tag === "BearerConnectionProfile"
                        ? routeProfile.wsBaseUrl
                        : "unused",
                    httpAuthorization: null,
                  } as PreparedConnection;
                }),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: () =>
                Effect.succeed({
                  client: {} as WsRpcProtocolClient,
                  initialConfig: Effect.never,
                  subscribeServerConfig: () => Stream.never,
                  probe: Effect.void,
                  closed: Effect.never,
                  ready: Effect.void,
                }),
            }),
            RpcHttp.layerRemoteHttpClient(async () => {
              fetchCount += 1;
              return Response.json({
                environmentId: entry.target.environmentId,
                label: "Mac",
                platform: { os: "darwin", arch: "arm64" },
                serverVersion: "0.0.0-test",
                capabilities: {},
              });
            }),
          ),
        ),
      );
      const lanRoute = { target: multi.target, profile: multi.profile };
      yield* driver.prepareAhead!(multi, lanRoute);
      yield* TestClock.adjust("500 millis");
      const expectedWsUrl = updated ? "ws://192.168.1.20:3774" : originalWsUrl;
      const connected = yield* driver.connect(
        { ...multi, profile: profile(expectedWsUrl) },
        () => Effect.void,
      );

      expect(connected.prepared.target._tag).toBe("BearerConnectionTarget");
      expect(connected.prepared.socketUrl).toBe(expectedWsUrl);
      expect(prepareCount).toBe(updated ? 2 : 1);
      expect(fetchCount).toBe(updated ? 1 : 0);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("retains only the winning lease when hedged routes finish together", () =>
    Effect.gen(function* () {
      const first = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const released: string[] = [];
      const connected = yield* connectOverRoutes(
        entry,
        () => Effect.succeed("answered"),
        (route) =>
          Effect.acquireRelease(Effect.succeed(lease), () =>
            Effect.sync(() => {
              released.push(routeId(route));
            }),
          ).pipe(
            Effect.tap(() => Deferred.succeed(first, undefined)),
            Effect.andThen(
              routeId(route) === "lan"
                ? Deferred.await(finish).pipe(Effect.as(lease))
                : Deferred.succeed(finish, undefined).pipe(Effect.as(lease)),
            ),
          ),
        () => Effect.void,
        3_000,
      ).pipe(Effect.forkChild);
      yield* Deferred.await(first);
      yield* TestClock.adjust("3 seconds");
      expect(yield* Fiber.join(connected)).toBe(lease);
      expect(released).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "defers the hedge while the preferred route receives bytes, then hedges on silence",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<() => void>();
        const attempted: string[] = [];
        const connected = yield* connectOverRoutes(
          entry,
          () => Effect.succeed("answered"),
          (route) =>
            Effect.gen(function* () {
              attempted.push(routeId(route));
              if (routeId(route) !== "lan") return lease;
              const progress = yield* RequestProgress;
              yield* Deferred.succeed(started, () => progress?.received());
              return yield* Effect.never;
            }),
          () => Effect.void,
          3_000,
        ).pipe(Effect.forkChild);
        const receive = yield* Deferred.await(started);
        for (let part = 0; part < 5; part++) {
          yield* TestClock.adjust("2 seconds");
          receive();
        }
        expect(attempted).toEqual(["lan"]);
        yield* TestClock.adjust(2_999);
        expect(attempted).toEqual(["lan"]);
        yield* TestClock.adjust(1);
        expect(yield* Fiber.join(connected)).toBe(lease);
        expect(attempted).toEqual(["lan", "tailnet"]);
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    { client: "phone", hedge: 1_200, timeout: 30_000 },
    { client: "desktop", hedge: 1_500, timeout: 15_000 },
    {
      client: "web and desktop defaults",
      hedge: WEB_CONNECTION_TIMINGS.routeFallbackDelayMs,
      timeout: 15_000,
      budgetMs: 1_000,
    },
  ])("reaches the relay when both direct dials stall on $client", ({ hedge, timeout, budgetMs }) =>
    Effect.gen(function* () {
      const relay = {
        target: new RelayConnectionTarget({
          environmentId: entry.target.environmentId,
          label: "Desk",
        }),
        profile: Option.none(),
      };
      const clock = yield* Clock.Clock;
      const before = clock.currentTimeMillisUnsafe();
      const attempts: Array<[string, number]> = [];
      const closed: string[] = [];
      const started = yield* Deferred.make<void>();
      const connection = yield* connectOverRoutes(
        { ...entry, alternateRoutes: [routes[1]!, relay] },
        // Pinned routes cannot send an HTTP probe ahead of the encrypted socket.
        () => Effect.succeed("unchecked"),
        (route) =>
          Effect.gen(function* () {
            const name = route === relay ? "relay" : routeId(route);
            attempts.push([name, clock.currentTimeMillisUnsafe() - before]);
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                closed.push(name);
              }),
            );
            if (route === relay) return yield* Effect.sleep(150).pipe(Effect.as(lease));
            yield* Deferred.succeed(started, undefined);
            yield* Effect.sleep(timeout);
            return yield* new ConnectionTransientError({
              reason: "timeout",
              detail: "silent direct route",
            });
          }),
        () => Effect.void,
        hedge,
      ).pipe(
        Effect.map(() => clock.currentTimeMillisUnsafe() - before),
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust(timeout + 150);
      const elapsed = yield* Fiber.join(connection);
      expect(elapsed).toBe(2 * hedge + 150);
      expect(elapsed).toBeLessThan(budgetMs ?? timeout);
      expect(attempts).toEqual([
        ["lan", 0],
        ["tailnet", hedge],
        ["relay", 2 * hedge],
      ]);
      expect(closed.toSorted()).toEqual(["lan", "tailnet"]);
    }).pipe(Effect.scoped),
  );

  it.effect("holds a third dial while either active route receives data and caps the race", () =>
    Effect.gen(function* () {
      const relay = {
        target: new RelayConnectionTarget({
          environmentId: entry.target.environmentId,
          label: "Desk",
        }),
        profile: Option.none(),
      };
      const extra = {
        target: new BearerConnectionTarget({
          environmentId: entry.target.environmentId,
          label: "Desk",
          connectionId: "extra",
        }),
        profile: Option.none(),
      };
      const first = yield* Deferred.make<() => void>();
      const next = yield* Deferred.make<() => void>();
      const started: string[] = [];
      const connecting = yield* connectOverRoutes(
        { ...entry, alternateRoutes: [routes[1]!, relay, extra] },
        () => Effect.succeed("unchecked"),
        (route) =>
          Effect.gen(function* () {
            started.push(route === relay ? "relay" : routeId(route));
            const progress = yield* RequestProgress;
            yield* Deferred.succeed(started.length === 1 ? first : next, () =>
              progress?.received(),
            );
            return yield* Effect.never;
          }),
        () => Effect.void,
        1_200,
      ).pipe(Effect.forkChild);
      const onFirst = yield* Deferred.await(first);
      yield* TestClock.adjust(1_200);
      const onNext = yield* Deferred.await(next);
      yield* TestClock.adjust(1_000);
      onFirst();
      yield* TestClock.adjust(1_000);
      onNext();
      yield* TestClock.adjust(1_199);
      expect(started).toEqual(["lan", "tailnet"]);
      yield* TestClock.adjust(1);
      expect(started).toEqual(["lan", "tailnet", "relay"]);
      yield* TestClock.adjust(5_000);
      expect(started).toHaveLength(3);
      yield* Fiber.interrupt(connecting);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "cancels both stalled routes together and waits for their releases before returning",
    () =>
      Effect.gen(function* () {
        const relay = {
          target: new RelayConnectionTarget({
            environmentId: entry.target.environmentId,
            label: "Desk",
          }),
          profile: Option.none(),
        };
        const clock = yield* Clock.Clock;
        const before = clock.currentTimeMillisUnsafe();
        const started = yield* Deferred.make<void>();
        const closed: string[] = [];
        const result = yield* connectOverRoutes(
          { ...entry, alternateRoutes: [routes[1]!, relay] },
          () => Effect.succeed("unchecked"),
          (route) =>
            Effect.gen(function* () {
              if (route === relay) return yield* Effect.sleep(150).pipe(Effect.as(lease));
              const name = routeId(route);
              yield* Effect.addFinalizer(() =>
                Effect.sleep(name === "lan" ? 250 : 350).pipe(
                  Effect.map(() => {
                    closed.push(name);
                  }),
                ),
              );
              yield* Deferred.succeed(started, undefined);
              return yield* Effect.never;
            }),
          () => Effect.void,
          1_200,
        ).pipe(
          Effect.map((value) => ({
            value,
            elapsed: clock.currentTimeMillisUnsafe() - before,
            closed: closed.toSorted(),
          })),
          Effect.forkChild,
        );
        yield* Deferred.await(started);
        yield* TestClock.adjust(4_000);
        const done = yield* Fiber.join(result);
        expect(done.value).toBe(lease);
        expect(done.closed).toEqual(["lan", "tailnet"]);
        expect(done.elapsed).toBe(2 * 1_200 + 150 + 350);
      }).pipe(Effect.scoped),
  );

  it.effect("hedges a stalled preferred route without discarding the route that connects", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const released = yield* Ref.make(false);
      const connected = yield* connectOverRoutes(
        entry,
        () => Effect.succeed("answered"),
        (route) =>
          routeId(route) === "lan"
            ? Effect.acquireRelease(Deferred.succeed(started, undefined), () =>
                Ref.set(released, true),
              ).pipe(Effect.andThen(Effect.never))
            : Effect.succeed(lease),
        () => Effect.void,
        3_000,
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("3 seconds");
      expect(yield* Fiber.join(connected)).toBe(lease);
      expect(yield* Ref.get(released)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["setup", "sync"] as const)(
    "falls back after a route stalls during %s and releases it",
    (stalledStage) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const released = yield* Ref.make(false);
        const failures: ConnectionDriver.ConnectionDriverProgress[] = [];
        const prepared = (target: typeof entry.target) => ({ target }) as PreparedConnection;
        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
                authorizeBearer: () => Effect.die("unused"),
                authorizeDpop: () => Effect.die("unused"),
                authorizeDpopHttp: () => Effect.die("unused"),
                renewDpopBeforeExpiry: () => Effect.die("unexpected renewal"),
              }),
              Layer.succeed(ConnectionResolver.ConnectionResolver, {
                prepare: (route) =>
                  routeId(route) === "lan" && stalledStage === "setup"
                    ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
                    : Effect.succeed(prepared(route.target)),
                prepareForUpdate: () => Effect.die("unused"),
              }),
              Layer.succeed(RpcSession.RpcSessionFactory, {
                connect: (connection) =>
                  Effect.acquireRelease(
                    Effect.succeed({
                      client: {} as WsRpcProtocolClient,
                      initialConfig: Effect.never,
                      subscribeServerConfig: () => Stream.never,
                      probe: Effect.void,
                      closed: Effect.never,
                      ready:
                        routeId({ target: connection.target, profile: Option.none() }) === "lan"
                          ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
                          : Effect.void,
                    } satisfies RpcSession.RpcSession),
                    () => Ref.set(released, true),
                  ),
              }),
              RpcHttp.layerRemoteHttpClient(fetch),
            ),
          ),
        );
        const fiber = yield* driver
          .connect(entry, (progress) =>
            Effect.sync(() => {
              failures.push(progress);
            }),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust(stalledStage === "setup" ? "15 seconds" : "75 seconds");
        const connected = yield* Fiber.join(fiber);
        expect(connected.prepared.target).toEqual(routes[1]!.target);
        expect(failures).toContainEqual(
          expect.objectContaining({
            stage: "route-failed",
            target: routes[0]!.target,
            error: expect.objectContaining({ reason: "timeout" }),
          }),
        );
        if (stalledStage === "sync") expect(yield* Ref.get(released)).toBe(true);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["pongs", "responses"] as const)(
    "bounds initial sync with continuous %s",
    (traffic) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
                authorizeBearer: () => Effect.die("unused"),
                authorizeDpop: () => Effect.die("unused"),
                authorizeDpopHttp: () => Effect.die("unused"),
                renewDpopBeforeExpiry: () => Effect.die("unexpected renewal"),
              }),
              Layer.succeed(ConnectionResolver.ConnectionResolver, {
                prepare: (route) => Effect.succeed({ target: route.target } as PreparedConnection),
                prepareForUpdate: () => Effect.die("unused"),
              }),
              Layer.succeed(RpcSession.RpcSessionFactory, {
                connect: () =>
                  Effect.succeed({
                    client: {} as WsRpcProtocolClient,
                    initialConfig: Effect.never,
                    subscribeServerConfig: () => Stream.never,
                    probe: Effect.void,
                    closed: Effect.never,
                    receivedAt: Clock.monotonicTimeNanos,
                    rpcReceivedAt:
                      traffic === "responses" ? Clock.monotonicTimeNanos : Effect.succeed(0n),
                    ready: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
                  }),
              }),
              RpcHttp.layerRemoteHttpClient(fetch),
            ),
          ),
        );
        const connected = yield* driver
          .connect({ ...entry, alternateRoutes: [] }, () => Effect.void)
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust(traffic === "pongs" ? "75 seconds" : "5 minutes");
        expect(connected.pollUnsafe()).toBeDefined();
        if (connected.pollUnsafe() !== undefined) {
          expect(yield* Fiber.join(connected)).toMatchObject({
            _tag: "Failure",
            failure: { reason: "timeout" },
          });
        }
      }).pipe(Effect.scoped),
  );

  it.effect("caps route triage at 2500 ms despite stale latency and trickling bytes", () =>
    Effect.gen(function* () {
      const url = "http://192.168.1.20:3773";
      const direct = {
        ...entry,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: "lan",
            environmentId: entry.target.environmentId,
            label: "Mac",
            httpBaseUrl: url,
            wsBaseUrl: "ws://192.168.1.20:3773",
          }),
        ),
      };
      const requested = yield* Deferred.make<void>();
      const body = yield* Stream.toReadableStreamEffect(
        Stream.fromEffect(Deferred.succeed(requested, undefined)).pipe(
          Stream.flatMap(() =>
            Stream.fromEffectRepeat(Effect.sleep(1_000).pipe(Effect.as(new Uint8Array([32])))),
          ),
        ),
      );
      const connected = yield* Effect.gen(function* () {
        const timing = yield* NetworkTiming;
        timing.observe(url, 100_000);
        const driver = yield* ConnectionDriver.make;
        return yield* driver.checkRoute(direct, direct);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              authorizeDpop: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.die("unexpected renewal"),
            }),
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: () => Effect.die("unused"),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, { connect: () => Effect.die("unused") }),
            RpcHttp.layerRemoteHttpClient(
              async () => new Response(body, { headers: { "content-type": "application/json" } }),
            ),
          ),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(requested);
      yield* TestClock.adjust(2_500);
      expect(connected.pollUnsafe()).toBeDefined();
      if (connected.pollUnsafe() !== undefined) expect(yield* Fiber.join(connected)).toBe("silent");
    }).pipe(Effect.scoped),
  );

  it.effect("reports failed reachability checks while T3 Connect is still preparing", () =>
    Effect.gen(function* () {
      const reported = yield* Deferred.make<ConnectionDriver.ConnectionDriverProgress>();
      const direct = {
        ...entry,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: "lan",
            environmentId: entry.target.environmentId,
            label: "Mac",
            httpBaseUrl: "http://192.168.1.20:3773",
            wsBaseUrl: "ws://192.168.1.20:3773",
          }),
        ),
        alternateRoutes: [
          {
            target: new RelayConnectionTarget({
              environmentId: entry.target.environmentId,
              label: "Mac",
            }),
            profile: Option.none(),
          },
        ],
      };
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              authorizeDpop: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.die("unexpected renewal"),
            }),
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: () => Effect.never,
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, { connect: () => Effect.die("unused") }),
            RpcHttp.layerRemoteHttpClient((() =>
              Promise.reject(new TypeError("Network unavailable"))) satisfies typeof fetch),
          ),
        ),
      );
      const fiber = yield* driver
        .connect(direct, (progress) =>
          progress.stage === "route-failed"
            ? Deferred.succeed(reported, progress).pipe(Effect.asVoid)
            : Effect.void,
        )
        .pipe(Effect.forkChild);
      const progress = yield* Deferred.await(reported);
      expect(progress).toMatchObject({
        stage: "route-failed",
        target: entry.target,
        error: { _tag: "ConnectionTransientError", reason: "network" },
      });
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.scoped),
  );

  it.effect("reaches T3 Connect before a dead LAN check finishes on cellular", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const attempted: string[] = [];
      const relay = {
        target: new RelayConnectionTarget({
          environmentId: entry.target.environmentId,
          label: "Mac",
        }),
        profile: Option.none(),
      };
      const fiber = yield* connectOverRoutes(
        { ...entry, alternateRoutes: [relay] },
        (route) =>
          route === relay
            ? Effect.succeed<RouteCheck>("unchecked")
            : Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.sleep(2_500)),
                Effect.as<RouteCheck>("silent"),
              ),
        (route) =>
          Effect.sync(() => {
            attempted.push(route.target._tag);
            return lease;
          }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust(200);
      expect(yield* Fiber.join(fiber)).toBe(lease);
      expect(attempted).toEqual(["RelayConnectionTarget"]);
    }).pipe(Effect.scoped),
  );

  it.effect("reports each failed route before trying its fallback", () =>
    Effect.gen(function* () {
      const lan = new ConnectionTransientError({ reason: "timeout", detail: "LAN timed out" });
      const tailnet = new ConnectionBlockedError({ reason: "authentication", detail: "Sign in" });
      const failures: Array<readonly [string, ConnectionTransientError | ConnectionBlockedError]> =
        [];
      const result = yield* connectOverRoutes(
        entry,
        () => Effect.succeed<RouteCheck>("answered"),
        (route) => {
          if (routeId(route) === "lan") return Effect.fail(lan);
          expect(failures).toEqual([["lan", lan]]);
          return Effect.fail(tailnet);
        },
        (route, error) =>
          Effect.sync(() => {
            failures.push([routeId(route), error]);
          }),
      ).pipe(Effect.result);
      expect(result._tag === "Failure" && result.failure).toBe(lan);
      expect(failures).toEqual([
        ["lan", lan],
        ["tailnet", tailnet],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("uses a fast second route after a short grace, cancelling the silent first check", () =>
    Effect.gen(function* () {
      const cancelled = yield* Ref.make(false);
      const started = yield* Deferred.make<void>();
      const attempted: string[] = [];
      const fiber = yield* connectOverRoutes(
        entry,
        (route) =>
          routeId(route) === "lan"
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.sleep(2_500)),
                Effect.as<RouteCheck>("silent"),
                Effect.onInterrupt(() => Ref.set(cancelled, true)),
              )
            : Effect.sleep(100).pipe(Effect.as<RouteCheck>("answered")),
        (route) =>
          Effect.sync(() => {
            attempted.push(routeId(route));
            return lease;
          }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust(300);
      expect(yield* Fiber.join(fiber)).toBe(lease);
      expect(attempted).toEqual(["tailnet"]);
      expect(yield* Ref.get(cancelled)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect.each([40, 150, 600])(
    "starts the best available route without an idle wait at %i ms RTT",
    (rtt) =>
      Effect.gen(function* () {
        const checked = yield* Deferred.make<void>();
        const attempts: Array<{ route: string; at: number }> = [];
        const clock = yield* Clock.Clock;
        const start = clock.currentTimeMillisUnsafe();
        const connected = yield* connectOverRoutes(
          entry,
          (route) =>
            routeId(route) === "lan"
              ? Effect.sleep(rtt).pipe(Effect.as<RouteCheck>("answered"))
              : Deferred.succeed(checked, undefined).pipe(Effect.as<RouteCheck>("unchecked")),
          (route) =>
            Effect.sync(() => {
              attempts.push({ route: routeId(route), at: clock.currentTimeMillisUnsafe() - start });
              return lease;
            }),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(checked);
        yield* TestClock.adjust(Math.min(rtt, 200));
        yield* Fiber.join(connected);
        expect(attempts).toEqual([
          { route: rtt < 200 ? "lan" : "tailnet", at: Math.min(rtt, 200) },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps preference when the first route answers within the grace", () =>
    Effect.gen(function* () {
      const attempted: string[] = [];
      const fiber = yield* connectOverRoutes(
        entry,
        (route) =>
          Effect.sleep(routeId(route) === "lan" ? 150 : 100).pipe(
            Effect.as<RouteCheck>("answered"),
          ),
        (route) =>
          Effect.sync(() => {
            attempted.push(routeId(route));
            return lease;
          }),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(300);
      expect(yield* Fiber.join(fiber)).toBe(lease);
      expect(attempted).toEqual(["lan"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "tries silent routes last and reports a transient failure before blocked failures",
    () =>
      Effect.gen(function* () {
        const attempted: string[] = [];
        const result = yield* connectOverRoutes(
          entry,
          (route) => Effect.succeed<RouteCheck>(routeId(route) === "lan" ? "silent" : "answered"),
          (route) => {
            attempted.push(routeId(route));
            return routeId(route) === "lan"
              ? Effect.fail(
                  new ConnectionTransientError({ reason: "transport", detail: "offline" }),
                )
              : Effect.fail(
                  new ConnectionBlockedError({ reason: "authentication", detail: "sign in" }),
                );
          },
        ).pipe(Effect.result);
        expect(attempted).toEqual(["tailnet", "lan"]);
        expect(result._tag === "Failure" && result.failure._tag).toBe("ConnectionTransientError");
      }).pipe(Effect.scoped),
  );

  const identityRefusal = () =>
    new ConnectionBlockedError({
      reason: "configuration",
      identityChanged: true,
      detail: "Desk answered with a different identity.",
    });
  const unreachable = () =>
    new ConnectionTransientError({ reason: "endpoint-unavailable", detail: "LAN unreachable" });

  it.effect.each([
    { arrival: "transient first", lanCheck: "answered" as RouteCheck },
    { arrival: "identity first", lanCheck: "silent" as RouteCheck },
  ])("reports an identity refusal over a transient failure, $arrival", ({ lanCheck }) =>
    Effect.gen(function* () {
      const attempted: string[] = [];
      const refusal = identityRefusal();
      const result = yield* connectOverRoutes(
        entry,
        (route) => Effect.succeed<RouteCheck>(routeId(route) === "lan" ? lanCheck : "answered"),
        (route) => {
          attempted.push(routeId(route));
          return routeId(route) === "lan" ? Effect.fail(unreachable()) : Effect.fail(refusal);
        },
      ).pipe(Effect.result);
      expect(attempted).toEqual(lanCheck === "silent" ? ["tailnet", "lan"] : ["lan", "tailnet"]);
      expect(result._tag === "Failure" && result.failure).toBe(refusal);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      arrival: "transient first",
      lanFailsAfter: 150,
      tailnetFailsAfter: 200,
      order: ["lan", "tailnet"],
    },
    {
      arrival: "identity first",
      lanFailsAfter: 400,
      tailnetFailsAfter: 50,
      order: ["tailnet", "lan"],
    },
  ])(
    "reports an identity refusal over a transient failure with hedging, $arrival",
    ({ lanFailsAfter, tailnetFailsAfter, order }) =>
      Effect.gen(function* () {
        const failed: string[] = [];
        const refusal = identityRefusal();
        const fiber = yield* connectOverRoutes(
          entry,
          () => Effect.succeed<RouteCheck>("answered"),
          (route) =>
            routeId(route) === "lan"
              ? Effect.sleep(lanFailsAfter).pipe(Effect.andThen(Effect.fail(unreachable())))
              : Effect.sleep(tailnetFailsAfter).pipe(Effect.andThen(Effect.fail(refusal))),
          (route) =>
            Effect.sync(() => {
              failed.push(routeId(route));
            }),
          100,
        ).pipe(Effect.result, Effect.forkChild);
        for (let step = 0; step < 20; step++) yield* TestClock.adjust(50);
        const result = yield* Fiber.join(fiber);
        expect(failed).toEqual(order);
        expect(result._tag === "Failure" && result.failure).toBe(refusal);
      }).pipe(Effect.scoped),
  );

  it.effect("short-circuits unsupported instead of trying another address of the same server", () =>
    Effect.gen(function* () {
      const attempted: string[] = [];
      const result = yield* connectOverRoutes(
        entry,
        () => Effect.succeed<RouteCheck>("answered"),
        (route) => {
          attempted.push(routeId(route));
          return Effect.fail(
            new ConnectionBlockedError({ reason: "unsupported", detail: "update" }),
          );
        },
      ).pipe(Effect.result);
      expect(attempted).toEqual(["lan"]);
      expect(result._tag === "Failure" && result.failure.reason).toBe("unsupported");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "starts the remembered last-good direct route immediately without the 200 ms grace wait",
    () =>
      Effect.gen(function* () {
        const lanStarted = yield* Deferred.make<void>();
        const attempts: Array<{ route: string; at: number }> = [];
        const clock = yield* Clock.Clock;
        const start = clock.currentTimeMillisUnsafe();
        const fiber = yield* connectOverRoutes(
          entry,
          (route) =>
            routeId(route) === "lan"
              ? Deferred.succeed(lanStarted, undefined).pipe(
                  Effect.andThen(Effect.sleep(2_500)),
                  Effect.as<RouteCheck>("silent"),
                )
              : Effect.sleep(15).pipe(Effect.as<RouteCheck>("answered")),
          (route) =>
            Effect.sync(() => {
              attempts.push({ route: routeId(route), at: clock.currentTimeMillisUnsafe() - start });
              return lease;
            }),
          () => Effect.void,
          1_200,
          "tailnet",
        ).pipe(Effect.forkChild);
        yield* Deferred.await(lanStarted);
        yield* TestClock.adjust(15);
        expect(yield* Fiber.join(fiber)).toBe(lease);
        expect(attempts).toEqual([{ route: "tailnet", at: 15 }]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "still prefers a higher-ranked route when it answers ahead of the remembered route",
    () =>
      Effect.gen(function* () {
        const attempts: Array<{ route: string; at: number }> = [];
        const clock = yield* Clock.Clock;
        const start = clock.currentTimeMillisUnsafe();
        const fiber = yield* connectOverRoutes(
          entry,
          (route) =>
            Effect.sleep(routeId(route) === "lan" ? 5 : 25).pipe(Effect.as<RouteCheck>("answered")),
          (route) =>
            Effect.sync(() => {
              attempts.push({ route: routeId(route), at: clock.currentTimeMillisUnsafe() - start });
              return lease;
            }),
          () => Effect.void,
          1_200,
          "tailnet",
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust(5);
        expect(yield* Fiber.join(fiber)).toBe(lease);
        expect(attempts).toEqual([{ route: "lan", at: 5 }]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "races an answering direct route immediately against an in-flight unchecked relay route",
    () =>
      Effect.gen(function* () {
        const relay = {
          target: new RelayConnectionTarget({
            environmentId: entry.target.environmentId,
            label: "Mac",
          }),
          profile: Option.none(),
        };
        const relayChecked = yield* Deferred.make<void>();
        const relayStarted = yield* Deferred.make<void>();
        const attempts: Array<{ route: string; at: number }> = [];
        const clock = yield* Clock.Clock;
        const start = clock.currentTimeMillisUnsafe();
        const fiber = yield* connectOverRoutes(
          { ...entry, alternateRoutes: [relay] },
          (route) =>
            route === relay
              ? Deferred.succeed(relayChecked, undefined).pipe(Effect.as<RouteCheck>("unchecked"))
              : Effect.sleep(250).pipe(Effect.as<RouteCheck>("answered")),
          (route) =>
            Effect.gen(function* () {
              attempts.push({
                route: route === relay ? "relay" : "lan",
                at: clock.currentTimeMillisUnsafe() - start,
              });
              if (route === relay) {
                yield* Deferred.succeed(relayStarted, undefined);
                return yield* Effect.never;
              }
              return lease;
            }),
          () => Effect.void,
          1_200,
        ).pipe(Effect.forkChild);
        yield* Deferred.await(relayChecked);
        // At 200 ms the grace expires and relay starts.
        yield* TestClock.adjust(200);
        yield* Deferred.await(relayStarted);
        // At 250 ms the direct route answers and immediately races relay (well before 1,200 ms hedge).
        yield* TestClock.adjust(50);
        expect(yield* Fiber.join(fiber)).toBe(lease);
        expect(attempts).toEqual([
          { route: "relay", at: 200 },
          { route: "lan", at: 250 },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "starts a remembered relay route immediately while racing a direct route that answers",
    () =>
      Effect.gen(function* () {
        const relay = {
          target: new RelayConnectionTarget({
            environmentId: entry.target.environmentId,
            label: "Mac",
          }),
          profile: Option.none(),
        };
        const relayStarted = yield* Deferred.make<void>();
        const attempts: Array<{ route: string; at: number }> = [];
        const clock = yield* Clock.Clock;
        const start = clock.currentTimeMillisUnsafe();
        const fiber = yield* connectOverRoutes(
          { ...entry, alternateRoutes: [relay] },
          (route) =>
            route === relay
              ? Effect.succeed<RouteCheck>("unchecked")
              : Effect.sleep(20).pipe(Effect.as<RouteCheck>("answered")),
          (route) =>
            Effect.gen(function* () {
              attempts.push({
                route: route === relay ? "relay" : "lan",
                at: clock.currentTimeMillisUnsafe() - start,
              });
              if (route === relay) {
                yield* Deferred.succeed(relayStarted, undefined);
                return yield* Effect.never;
              }
              return lease;
            }),
          () => Effect.void,
          1_200,
          "relay",
        ).pipe(Effect.forkChild);
        yield* Deferred.await(relayStarted);
        expect(attempts).toEqual([{ route: "relay", at: 0 }]);
        yield* TestClock.adjust(20);
        expect(yield* Fiber.join(fiber)).toBe(lease);
        expect(attempts).toEqual([
          { route: "relay", at: 0 },
          { route: "lan", at: 20 },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "remembers the winning route in ConnectionDriver across cold launch and reconnects",
    () =>
      Effect.gen(function* () {
        const saved = new Map<string, string>();
        const lanUrl = "http://192.168.1.20:3773";
        const tailnetUrl = "https://mac.tailnet.ts.net:3773";
        const multiRouteEntry: ConnectionCatalogEntry = {
          target: routes[0]!.target,
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: "lan",
              environmentId: entry.target.environmentId,
              label: "Desk",
              httpBaseUrl: lanUrl,
              wsBaseUrl: "ws://192.168.1.20:3773",
            }),
          ),
          enabled: true,
          alternateRoutes: [
            {
              target: routes[1]!.target,
              profile: Option.some(
                new BearerConnectionProfile({
                  connectionId: "tailnet",
                  environmentId: entry.target.environmentId,
                  label: "Desk",
                  httpBaseUrl: tailnetUrl,
                  wsBaseUrl: "wss://mac.tailnet.ts.net:3773",
                }),
              ),
            },
          ],
        };
        const cache = Persistence.EnvironmentCacheStore.of({
          loadShell: () => Effect.succeed(Option.none()),
          saveShell: () => Effect.void,
          loadThread: () => Effect.succeed(Option.none()),
          saveThread: () => Effect.void,
          removeThread: () => Effect.void,
          loadServerConfig: () => Effect.succeed(Option.none()),
          saveServerConfig: () => Effect.void,
          loadVcsRefs: () => Effect.succeed(Option.none()),
          saveVcsRefs: () => Effect.void,
          removeVcsRefs: () => Effect.void,
          clearVcsRefs: () => Effect.void,
          loadLastRoute: (environmentId) =>
            Effect.sync(() => Option.fromUndefinedOr(saved.get(environmentId))),
          saveLastRoute: (environmentId, id) =>
            Effect.sync(() => {
              saved.set(environmentId, id);
            }),
          clear: () => Effect.void,
        });
        const descriptorResponse = () =>
          new Response(
            JSON.stringify({
              environmentId: entry.target.environmentId,
              label: "Desk",
              platform: { os: "darwin", arch: "arm64" },
              serverVersion: "1.0.0",
              capabilities: {},
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        const tailnetChecked = yield* Deferred.make<void>();
        const savedRoute = yield* Deferred.make<string>();
        const makeDriver = () =>
          ConnectionDriver.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(Persistence.EnvironmentCacheStore, {
                  ...cache,
                  saveLastRoute: (environmentId, id) =>
                    Effect.sync(() => {
                      saved.set(environmentId, id);
                    }).pipe(Effect.andThen(Deferred.succeed(savedRoute, id)), Effect.asVoid),
                }),
                Layer.succeed(RecentEnvironmentDescriptors, {
                  remember: (url) =>
                    url === tailnetUrl
                      ? Deferred.succeed(tailnetChecked, undefined).pipe(Effect.asVoid)
                      : Effect.void,
                  recent: () => Effect.succeed(Option.none()),
                }),
                Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
                  authorizeBearer: () => Effect.die("unused"),
                  authorizeDpop: () => Effect.die("unused"),
                  authorizeDpopHttp: () => Effect.die("unused"),
                  renewDpopBeforeExpiry: () => Effect.die("unused"),
                }),
                Layer.succeed(ConnectionResolver.ConnectionResolver, {
                  prepare: (route) =>
                    Effect.succeed({
                      target: route.target,
                      environmentId: route.target.environmentId,
                      label: route.target.label,
                      httpBaseUrl: routeId(route) === "lan" ? lanUrl : tailnetUrl,
                      socketUrl:
                        routeId(route) === "lan"
                          ? "ws://192.168.1.20:3773/ws"
                          : "wss://mac.tailnet.ts.net:3773/ws",
                      httpAuthorization: null,
                    } satisfies PreparedConnection),
                  prepareForUpdate: () => Effect.die("unused"),
                }),
                Layer.succeed(RpcSession.RpcSessionFactory, {
                  connect: () =>
                    Effect.succeed({
                      client: {} as WsRpcProtocolClient,
                      initialConfig: Effect.never,
                      subscribeServerConfig: () => Stream.never,
                      probe: Effect.void,
                      closed: Effect.never,
                      ready: Effect.void,
                    }),
                }),
                RpcHttp.layerRemoteHttpClient(async (input) => {
                  const url = typeof input === "string" ? input : input.toString();
                  if (url.startsWith(lanUrl)) {
                    // Never answers (dead LAN).
                    return await new Promise<Response>(() => {});
                  }
                  return descriptorResponse();
                }),
              ),
            ),
          );

        // First launch: tailnet answers, waits 200 ms grace for dead LAN, then persists "tailnet".
        const driver1 = yield* makeDriver();
        const first = yield* driver1
          .connect(multiRouteEntry, () => Effect.void)
          .pipe(Effect.forkChild);
        yield* Deferred.await(tailnetChecked);
        yield* TestClock.adjust(200);
        const lease1 = yield* Fiber.join(first);
        expect(routeId({ target: lease1.prepared.target, profile: Option.none() })).toBe("tailnet");
        expect(yield* Deferred.await(savedRoute)).toBe("tailnet");

        // Second launch (fresh driver reading persisted last route): starts tailnet with 0 ms grace.
        const driver2 = yield* makeDriver();
        const lease2 = yield* driver2.connect(multiRouteEntry, () => Effect.void);
        expect(routeId({ target: lease2.prepared.target, profile: Option.none() })).toBe("tailnet");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "dials a remembered HTTPS direct route without a descriptor preflight when upgrade headers are enabled, while still checking plain HTTP LAN",
    () =>
      Effect.gen(function* () {
        const lanUrl = "http://192.168.1.20:3773/";
        const tailnetUrl = "https://mac.tailnet.ts.net:3773/";
        const descriptorFetches: string[] = [];
        const multiRouteEntry: ConnectionCatalogEntry = {
          target: new BearerConnectionTarget({
            environmentId: entry.target.environmentId,
            label: "Desk",
            connectionId: "lan",
          }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: "lan",
              environmentId: entry.target.environmentId,
              label: "Desk",
              httpBaseUrl: lanUrl,
              wsBaseUrl: "ws://192.168.1.20:3773/",
            }),
          ),
          alternateRoutes: [
            {
              target: new BearerConnectionTarget({
                environmentId: entry.target.environmentId,
                label: "Desk",
                connectionId: "tailnet",
              }),
              profile: Option.some(
                new BearerConnectionProfile({
                  connectionId: "tailnet",
                  environmentId: entry.target.environmentId,
                  label: "Desk",
                  httpBaseUrl: tailnetUrl,
                  wsBaseUrl: "wss://mac.tailnet.ts.net:3773/",
                }),
              ),
            },
          ],
          enabled: true,
        };
        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(RpcSession.WebSocketUpgradeHeaders, true),
              Layer.succeed(Persistence.EnvironmentCacheStore, {
                loadShell: () => Effect.succeed(Option.none()),
                saveShell: () => Effect.void,
                loadThread: () => Effect.succeed(Option.none()),
                saveThread: () => Effect.void,
                removeThread: () => Effect.void,
                loadServerConfig: () => Effect.succeed(Option.none()),
                saveServerConfig: () => Effect.void,
                loadVcsRefs: () => Effect.succeed(Option.none()),
                saveVcsRefs: () => Effect.void,
                removeVcsRefs: () => Effect.void,
                clearVcsRefs: () => Effect.void,
                loadLastRoute: () => Effect.succeed(Option.some("tailnet")),
                saveLastRoute: () => Effect.void,
                clear: () => Effect.void,
              }),
              Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
                authorizeBearer: () => Effect.die("unused"),
                authorizeDpop: () => Effect.die("unused"),
                authorizeDpopHttp: () => Effect.die("unused"),
                renewDpopBeforeExpiry: () => Effect.die("unused"),
              }),
              Layer.succeed(ConnectionResolver.ConnectionResolver, {
                prepare: (route) =>
                  Effect.succeed({
                    target: route.target,
                    environmentId: route.target.environmentId,
                    label: route.target.label,
                    httpBaseUrl: routeId(route) === "lan" ? lanUrl : tailnetUrl,
                    socketUrl:
                      routeId(route) === "lan"
                        ? "ws://192.168.1.20:3773/ws"
                        : "wss://mac.tailnet.ts.net:3773/ws",
                    httpAuthorization: null,
                  } satisfies PreparedConnection),
                prepareForUpdate: () => Effect.die("unused"),
              }),
              Layer.succeed(RpcSession.RpcSessionFactory, {
                connect: () =>
                  Effect.succeed({
                    client: {} as WsRpcProtocolClient,
                    initialConfig: Effect.never,
                    subscribeServerConfig: () => Stream.never,
                    probe: Effect.void,
                    closed: Effect.never,
                    ready: Effect.void,
                  }),
              }),
              RpcHttp.layerRemoteHttpClient(async (input) => {
                const url = typeof input === "string" ? input : input.toString();
                descriptorFetches.push(url);
                // Both HTTP descriptors stall (e.g., dead LAN and blackholed keep-alive on tailnet).
                return await new Promise<Response>(() => {});
              }),
            ),
          ),
        );

        const lease = yield* driver.connect(multiRouteEntry, () => Effect.void);
        expect(routeId({ target: lease.prepared.target, profile: Option.none() })).toBe("tailnet");
        // Plain HTTP LAN was checked, but HTTPS tailnet dialed immediately without a descriptor fetch.
        expect(descriptorFetches.some((url) => url.startsWith(lanUrl))).toBe(true);
        expect(descriptorFetches.some((url) => url.startsWith(tailnetUrl))).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["dead", "slow"] as const)(
    "checks an address whose first request is %s",
    (first) =>
      Effect.gen(function* () {
        let attempt = 0;
        const slowAnswers: Array<() => void> = [];
        const tailnetUrl = "https://mac.tailnet.ts.net:3773";
        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
                authorizeBearer: () => Effect.die("unused"),
                authorizeDpop: () => Effect.die("unused"),
                authorizeDpopHttp: () => Effect.die("unused"),
                renewDpopBeforeExpiry: () => Effect.die("unused"),
              }),
              Layer.succeed(ConnectionResolver.ConnectionResolver, {
                prepare: () => Effect.die("unused"),
                prepareForUpdate: () => Effect.die("unused"),
              }),
              Layer.succeed(RpcSession.RpcSessionFactory, {
                connect: () => Effect.die("unused"),
              }),
              RpcHttp.layerRemoteHttpClient(async () => {
                attempt += 1;
                if (first === "slow") {
                  await new Promise<void>((resolve) => slowAnswers.push(resolve));
                } else if (attempt === 1) {
                  return await new Promise<Response>(() => {});
                }
                return Response.json({
                  environmentId: "desk",
                  label: "Desk",
                  platform: { os: "darwin", arch: "arm64" },
                  serverVersion: "0.0.0-test",
                  capabilities: { repositoryIdentity: true },
                });
              }),
            ),
          ),
        );
        const tailnetRoute: ConnectionRoute = {
          target: routes[1]!.target,
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: "tailnet",
              environmentId: EnvironmentId.make("desk"),
              label: "Desk",
              httpBaseUrl: tailnetUrl,
              wsBaseUrl: "wss://mac.tailnet.ts.net:3773",
            }),
          ),
        };
        const fiber = yield* driver.checkRoute(entry, tailnetRoute).pipe(Effect.forkChild);
        yield* TestClock.adjust("500 millis");
        // The second request opened a new connection; an answer to the first still counts.
        slowAnswers[0]?.();
        expect(yield* Fiber.join(fiber)).toBe("answered");
        expect(attempt).toBe(2);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "falls back to ticket auth when a header-authorized upgrade is refused with HTTP 401",
    () =>
      Effect.gen(function* () {
        let refusedHost = false;
        let connects = 0;
        const refusedCalls: Array<{ readonly url: string; readonly refused: boolean }> = [];
        const preparedHeader: PreparedConnection = {
          target: entry.target,
          environmentId: entry.target.environmentId,
          label: "Desk",
          httpBaseUrl: "https://mac.tailnet.ts.net:3773",
          socketUrl: "wss://mac.tailnet.ts.net:3773/ws",
          socketHeaders: { authorization: "Bearer token-1" },
          httpAuthorization: { _tag: "Bearer", token: "token-1" },
        };
        const preparedTicket: PreparedConnection = {
          target: entry.target,
          environmentId: entry.target.environmentId,
          label: "Desk",
          httpBaseUrl: "https://mac.tailnet.ts.net:3773",
          socketUrl: "wss://mac.tailnet.ts.net:3773/ws?wsTicket=ticket-1",
          httpAuthorization: { _tag: "Bearer", token: "token-1" },
        };
        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
                authorizeBearer: () => Effect.die("unused"),
                authorizeDpop: () => Effect.die("unused"),
                authorizeDpopHttp: () => Effect.die("unused"),
                renewDpopBeforeExpiry: () => Effect.die("unused"),
                setUpgradeHeadersRefused: (url, refused) =>
                  Effect.sync(() => {
                    refusedHost = refused;
                    refusedCalls.push({ url, refused });
                  }),
              }),
              Layer.succeed(ConnectionResolver.ConnectionResolver, {
                prepare: () => Effect.succeed(refusedHost ? preparedTicket : preparedHeader),
                prepareForUpdate: () => Effect.die("unused"),
              }),
              Layer.succeed(RpcSession.RpcSessionFactory, {
                connect: (prepared) =>
                  Effect.suspend(() => {
                    connects += 1;
                    if (prepared.socketHeaders !== undefined) {
                      return Effect.fail(
                        new ConnectionTransientError({
                          reason: "transport",
                          detail: "Upgrade refused",
                          httpStatus: 401,
                        }),
                      );
                    }
                    return Effect.succeed({
                      client: {} as WsRpcProtocolClient,
                      initialConfig: Effect.never,
                      subscribeServerConfig: () => Stream.never,
                      probe: Effect.void,
                      closed: Effect.never,
                      ready: Effect.void,
                    });
                  }),
              }),
              RpcHttp.layerRemoteHttpClient(fetch),
            ),
          ),
        );
        const winning = yield* driver.connect({ ...entry, alternateRoutes: [] }, () => Effect.void);
        expect(connects).toBe(2);
        expect(winning.prepared.socketUrl).toContain("wsTicket=ticket-1");
        expect(refusedHost).toBe(true);
        expect(refusedCalls).toEqual([{ url: "https://mac.tailnet.ts.net:3773", refused: true }]);
      }).pipe(Effect.scoped),
  );

  it.effect("closes a connection that direct sign-in opened when T3 Connect refuses it later", () =>
    Effect.gen(function* () {
      const refusal = yield* Deferred.make<never, ConnectionBlockedError>();
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              authorizeDpop: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.never,
              directSignInRefused: () => Deferred.await(refusal),
            }),
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: () =>
                Effect.succeed({
                  target: entry.target,
                  environmentId: entry.target.environmentId,
                  label: "Desk",
                  httpBaseUrl: "https://tunnel.example.test",
                  socketUrl: "wss://tunnel.example.test/ws",
                  httpAuthorization: {
                    _tag: "Dpop",
                    accessToken: "direct-token",
                    expiresAtEpochMs: 3_600_000,
                  },
                } satisfies PreparedConnection),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: () =>
                Effect.succeed({
                  client: {} as WsRpcProtocolClient,
                  initialConfig: Effect.never,
                  subscribeServerConfig: () => Stream.never,
                  probe: Effect.void,
                  closed: Effect.never,
                  ready: Effect.void,
                }),
            }),
            RpcHttp.layerRemoteHttpClient(fetch),
          ),
        ),
      );
      const lease = yield* driver.connect({ ...entry, alternateRoutes: [] }, () => Effect.void);
      const closed = yield* lease.session.closed.pipe(
        Effect.flip,
        Effect.forkChild({ startImmediately: true }),
      );
      expect(closed.pollUnsafe()).toBeUndefined();
      yield* Deferred.fail(
        refusal,
        new ConnectionBlockedError({ reason: "permission", detail: "Link removed" }),
      );
      expect(yield* Fiber.join(closed)).toMatchObject({ detail: "Link removed" });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "evicts a cached relay token and retries once when a skipped-descriptor relay socket fails",
    () =>
      Effect.gen(function* () {
        const evicted: string[] = [];
        let attempts = 0;
        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
                authorizeBearer: () => Effect.die("unused"),
                authorizeDpop: () => Effect.die("unused"),
                authorizeDpopHttp: () => Effect.die("unused"),
                renewDpopBeforeExpiry: () => Effect.never,
                evictCachedDpopToken: (_envId, token) =>
                  Effect.sync(() => {
                    evicted.push(token);
                  }),
              }),
              Layer.succeed(ConnectionResolver.ConnectionResolver, {
                prepare: () =>
                  Effect.sync(() => {
                    attempts += 1;
                    return attempts === 1
                      ? ({
                          target: entry.target,
                          environmentId: entry.target.environmentId,
                          label: "Desk",
                          httpBaseUrl: "https://stale-tunnel.example.test",
                          socketUrl: "wss://stale-tunnel.example.test/ws",
                          socketHeaders: { authorization: "DPoP stale-token" },
                          httpAuthorization: {
                            _tag: "Dpop",
                            accessToken: "stale-token",
                            expiresAtEpochMs: 3_600_000,
                          },
                          fromCachedRelayToken: true,
                        } satisfies PreparedConnection)
                      : ({
                          target: entry.target,
                          environmentId: entry.target.environmentId,
                          label: "Desk",
                          httpBaseUrl: "https://fresh-tunnel.example.test",
                          socketUrl: "wss://fresh-tunnel.example.test/ws",
                          httpAuthorization: {
                            _tag: "Dpop",
                            accessToken: "fresh-token",
                            expiresAtEpochMs: 3_600_000,
                          },
                        } satisfies PreparedConnection);
                  }),
                prepareForUpdate: () => Effect.die("unused"),
              }),
              Layer.succeed(RpcSession.RpcSessionFactory, {
                connect: (prepared) =>
                  prepared.fromCachedRelayToken === true
                    ? Effect.fail(
                        new ConnectionTransientError({
                          reason: "transport",
                          detail: "Dead tunnel",
                        }),
                      )
                    : Effect.succeed({
                        client: {} as WsRpcProtocolClient,
                        initialConfig: Effect.never,
                        subscribeServerConfig: () => Stream.never,
                        probe: Effect.void,
                        closed: Effect.never,
                        ready: Effect.void,
                      }),
              }),
              RpcHttp.layerRemoteHttpClient(fetch),
            ),
          ),
        );
        const winning = yield* driver.connect({ ...entry, alternateRoutes: [] }, () => Effect.void);
        expect(attempts).toBe(2);
        expect(evicted).toEqual(["stale-token"]);
        expect(winning.prepared.httpBaseUrl).toBe("https://fresh-tunnel.example.test");
      }).pipe(Effect.scoped),
  );
});

it.effect("review: an encrypted HTTP response survives losing-route teardown after ready", () =>
  Effect.gen(function* () {
    const envId = entry.target.environmentId;
    const registry = makeE2eSessionRegistry({ now: () => 0, schedule: () => () => {} });
    const watched = yield* Deferred.make<EncryptedStream>();
    const headers = yield* Deferred.make<void>();
    const makeStream = (id: number): EncryptedStream => ({
      id,
      respond: async () => {},
      writeBody: async () => {},
      consume: () => {},
      writeMessage: async () => {},
      closeSocket: async () => {},
      reset: () => {},
    });
    const selectedStream = makeStream(1);
    const losingStream = makeStream(1);
    const selectedHandle: E2eSessionHandle = { openStream: async () => selectedStream };
    const losingHandle: E2eSessionHandle = { openStream: async () => losingStream };
    const fetch = makeEnvironmentFetch({
      fetch: async () => {
        throw new Error("unexpected plain fetch");
      },
      sessions: {
        ...registry,
        watch: (...args) => {
          const remove = registry.watch(...args);
          Deferred.doneUnsafe(watched, Exit.succeed(args[2]));
          return remove;
        },
      },
    });
    const respond = (stream: EncryptedStream) => {
      registry.dispatch(envId, { type: "response", stream, head: { s: 200 }, fin: false });
      if (stream === selectedStream) {
        registry.dispatch(envId, {
          type: "body",
          stream,
          bytes: new TextEncoder().encode("snapshot"),
          fin: true,
        });
      }
    };
    const winnerStarted = yield* Deferred.make<void>();
    const win = yield* Deferred.make<void>();
    const loseReady = yield* Deferred.make<void>();
    const releaseStarted = yield* Deferred.make<void>();
    const finishRelease = yield* Deferred.make<void>();
    // Mirror the multi-session stack from ed12a297ba so the test runs against both base
    // single-handle registry.ts and the destination branch's live-handle registry.
    const liveHandles: E2eSessionHandle[] = [];
    const label = pseudoOriginLabel(envId);
    const openSession = (handle: E2eSessionHandle) => {
      if (!liveHandles.includes(handle)) liveHandles.push(handle);
      registry.opened(envId, handle);
    };
    const endSession = (handle: E2eSessionHandle) => {
      const index = liveHandles.indexOf(handle);
      if (index >= 0) liveHandles.splice(index, 1);
      registry.ended(envId, undefined, handle);
      const fallback = liveHandles.at(-1);
      if (fallback !== undefined && !registry.isCurrent(label, fallback)) {
        registry.opened(envId, fallback);
      }
    };
    const connection = yield* connectOverRoutes(
      entry,
      () => Effect.succeed("answered"),
      (route) =>
        routeId(route) === "lan"
          ? Effect.sync(() => openSession(selectedHandle)).pipe(
              Effect.andThen(Deferred.succeed(winnerStarted, undefined)),
              Effect.andThen(Deferred.await(win)),
              Effect.as(lease),
            )
          : Effect.acquireRelease(
              Effect.sync(() => openSession(losingHandle)),
              () =>
                Deferred.succeed(releaseStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(finishRelease)),
                  Effect.andThen(Effect.sync(() => endSession(losingHandle))),
                ),
            ).pipe(
              Effect.andThen(Deferred.succeed(loseReady, undefined)),
              Effect.andThen(Effect.never),
            ),
      () => Effect.void,
      1_200,
    ).pipe(
      Effect.andThen(
        Effect.tryPromise(async () => {
          const response = await fetch(`${pseudoOrigin(envId)}/api/thread-snapshot`);
          Deferred.doneUnsafe(headers, Exit.void);
          return response.text();
        }),
      ),
      Effect.forkScoped,
    );
    yield* Deferred.await(winnerStarted);
    yield* TestClock.adjust("1200 millis");
    yield* Deferred.await(loseReady);
    yield* Deferred.succeed(win, undefined);
    yield* Deferred.await(releaseStarted);
    yield* TestClock.adjust("100 millis");
    const beganBeforeLoserClosed = yield* Deferred.isDone(watched);
    if (beganBeforeLoserClosed) {
      respond(yield* Deferred.await(watched));
      yield* Deferred.await(headers);
    }
    yield* Deferred.succeed(finishRelease, undefined);
    if (!beganBeforeLoserClosed) respond(yield* Deferred.await(watched));
    const result = yield* Effect.result(Fiber.join(connection));
    expect(result).toMatchObject({ _tag: "Success", success: "snapshot" });
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect("review: cancelling an unfinished route attempt releases every started scope", () =>
  Effect.gen(function* () {
    const attemptScope = yield* Scope.make();
    const firstStarted = yield* Deferred.make<void>();
    const secondStarted = yield* Deferred.make<void>();
    const released: string[] = [];
    const attempt = yield* connectOverRoutes(
      entry,
      () => Effect.succeed("answered"),
      (route) =>
        Effect.acquireRelease(
          Deferred.succeed(routeId(route) === "lan" ? firstStarted : secondStarted, undefined),
          () =>
            Effect.sync(() => {
              released.push(routeId(route));
            }),
        ).pipe(Effect.andThen(Effect.never)),
      () => Effect.void,
      1_200,
    ).pipe(Scope.provide(attemptScope), Effect.forkScoped);
    yield* Deferred.await(firstStarted);
    yield* TestClock.adjust("1200 millis");
    yield* Deferred.await(secondStarted);
    yield* Fiber.interrupt(attempt);
    yield* Scope.close(attemptScope, Exit.void);
    expect([...released].sort()).toEqual(["lan", "tailnet"]);
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect("does not hedge onto a silent route while an active route is still connecting", () =>
  Effect.gen(function* () {
    const relay = {
      target: new RelayConnectionTarget({
        environmentId: entry.target.environmentId,
        label: "Tower",
      }),
      profile: Option.none(),
    } satisfies ConnectionRoute;
    const twoRoutes: ConnectionCatalogEntry = {
      ...routes[0]!,
      enabled: true,
      alternateRoutes: [relay],
    };
    const started: string[] = [];
    const finishRelay = yield* Deferred.make<void>();
    const relayStarted = yield* Deferred.make<void>();
    const fiber = yield* connectOverRoutes(
      twoRoutes,
      (route) =>
        route.target._tag === "RelayConnectionTarget"
          ? Effect.succeed<RouteCheck>("unchecked")
          : Effect.sleep(2_500).pipe(Effect.as<RouteCheck>("silent")),
      (route) =>
        Effect.gen(function* () {
          const id = route.target._tag === "RelayConnectionTarget" ? "relay" : routeId(route);
          started.push(id);
          if (id === "relay") {
            yield* Deferred.succeed(relayStarted, undefined);
            yield* Deferred.await(finishRelay);
          }
          return lease;
        }),
      () => Effect.void,
      1_200,
      "relay",
    ).pipe(Effect.forkChild);

    yield* Deferred.await(relayStarted);
    // Past both the 1.2 s hedge delay and the 2.5 s silent route check timeout:
    // the dead silent route must not start concurrently with the live relay connect.
    yield* TestClock.adjust("3 seconds");
    expect(started).toEqual(["relay"]);

    yield* Deferred.succeed(finishRelay, undefined);
    expect(yield* Fiber.join(fiber)).toBe(lease);
    expect(started).toEqual(["relay"]);
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect.each([false, true])(
  "reuses preflight authorization only when the host identity stays the same (changed: %s)",
  (changed) =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("desk");
      const tailnetUrl = "http://route.test:3774/";
      const tailnetTarget = new BearerConnectionTarget({
        environmentId,
        label: "Tower",
        connectionId: `learned:${environmentId}:http://route.test:3774`,
      });
      const tailnetRoute: ConnectionRoute = {
        target: tailnetTarget,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: tailnetTarget.connectionId,
            environmentId,
            label: "Tower",
            httpBaseUrl: tailnetUrl,
            wsBaseUrl: "ws://route.test:3774/",
            learned: true,
            authorization: "t3-connect",
            network: "tailscale",
          }),
        ),
      };
      const relayRoute: ConnectionRoute = {
        target: new RelayConnectionTarget({ environmentId, label: "Tower" }),
        profile: Option.none(),
      };
      const twoRouteEntry: ConnectionCatalogEntry = {
        ...tailnetRoute,
        enabled: true,
        alternateRoutes: [relayRoute],
      };
      let descriptorRequests = 0;
      let prepareCalls = 0;
      let descriptorEnvironment = environmentId;
      const openedTargets: string[] = [];
      const prepared: PreparedConnection = {
        environmentId,
        label: "Tower",
        httpBaseUrl: tailnetUrl,
        socketUrl: "ws://route.test:3774/ws",
        httpAuthorization: { _tag: "Bearer", token: "tok" },
        target: tailnetTarget,
      };
      const fakeSession: RpcSession.RpcSession = {
        client: {} as WsRpcProtocolClient,
        initialConfig: Effect.succeed({
          environment: { environmentId, label: "Tower", capabilities: {} },
        } as never),
        subscribeServerConfig: () => Stream.empty,
        ready: Effect.void,
        probe: Effect.void,
        closed: Effect.never,
      };
      const fakeFetch: typeof globalThis.fetch = async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/.well-known/t3/environment")) {
          descriptorRequests += 1;
          return Response.json({
            environmentId: descriptorEnvironment,
            label: "Tower",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          });
        }
        return new Response("not found", { status: 404 });
      };
      const layer = ConnectionDriver.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            RpcHttp.layerRemoteHttpClient(fakeFetch),
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: (route) =>
                Effect.sync(() => {
                  prepareCalls += 1;
                  return route.target._tag === "RelayConnectionTarget"
                    ? { ...prepared, target: route.target, httpAuthorization: null }
                    : prepared;
                }),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: (connection) =>
                Effect.sync(() => {
                  openedTargets.push(connection.target._tag);
                  return fakeSession;
                }),
            }),
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              authorizeDpop: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.never,
            }),
          ),
        ),
      );
      const driver = yield* ConnectionDriver.ConnectionDriver.pipe(Effect.provide(layer));
      expect(yield* driver.preflight(twoRouteEntry, tailnetRoute)).toBe(true);
      expect(descriptorRequests).toBe(1);
      expect(prepareCalls).toBe(1);

      if (changed) descriptorEnvironment = EnvironmentId.make("new-network-other-host");
      const connected = yield* driver.connect(twoRouteEntry, () => Effect.void);
      expect(descriptorRequests).toBe(2);
      if (changed) {
        expect(openedTargets).toEqual(["RelayConnectionTarget"]);
        expect(connected.prepared.target).toEqual(relayRoute.target);
      } else {
        expect(connected.prepared).toBe(prepared);
        expect(prepareCalls).toBe(1);
      }
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect("invalidates cached and in-flight preflight results when the network path changes", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("desk");
    const tailnetUrl = "http://route.test:3774/";
    const tailnetTarget = new BearerConnectionTarget({
      environmentId,
      label: "Tower",
      connectionId: `learned:${environmentId}:http://route.test:3774`,
    });
    const tailnetRoute: ConnectionRoute = {
      target: tailnetTarget,
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId: tailnetTarget.connectionId,
          environmentId,
          label: "Tower",
          httpBaseUrl: tailnetUrl,
          wsBaseUrl: "ws://route.test:3774/",
          learned: true,
          authorization: "t3-connect",
          network: "tailscale",
        }),
      ),
    };
    const singleEntry: ConnectionCatalogEntry = { ...tailnetRoute, enabled: true };
    const releasePrepare = yield* Deferred.make<void>();
    const prepareStarted = yield* Deferred.make<void>();
    let prepareCalls = 0;
    const prepared: PreparedConnection = {
      environmentId,
      label: "Tower",
      httpBaseUrl: tailnetUrl,
      socketUrl: "ws://route.test:3774/ws",
      httpAuthorization: { _tag: "Bearer", token: "tok" },
      target: tailnetTarget,
    };
    const fakeSession: RpcSession.RpcSession = {
      client: {} as WsRpcProtocolClient,
      initialConfig: Effect.succeed({
        environment: { environmentId, label: "Tower", capabilities: {} },
      } as never),
      subscribeServerConfig: () => Stream.empty,
      ready: Effect.void,
      probe: Effect.void,
      closed: Effect.never,
    };
    const fakeFetch: typeof globalThis.fetch = async () =>
      Response.json({
        environmentId,
        label: "Tower",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true },
      });
    const layer = ConnectionDriver.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          RpcHttp.layerRemoteHttpClient(fakeFetch),
          Layer.succeed(ConnectionResolver.ConnectionResolver, {
            prepare: () =>
              Effect.gen(function* () {
                prepareCalls += 1;
                if (prepareCalls === 1) {
                  yield* Deferred.succeed(prepareStarted, undefined);
                  yield* Deferred.await(releasePrepare);
                }
                return prepared;
              }),
            prepareForUpdate: () => Effect.die("unused"),
          }),
          Layer.succeed(RpcSession.RpcSessionFactory, {
            connect: () => Effect.succeed(fakeSession),
          }),
          Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
            authorizeBearer: () => Effect.die("unused"),
            authorizeDpop: () => Effect.die("unused"),
            authorizeDpopHttp: () => Effect.die("unused"),
            renewDpopBeforeExpiry: () => Effect.never,
          }),
        ),
      ),
    );
    const driver = yield* ConnectionDriver.ConnectionDriver.pipe(Effect.provide(layer));
    const preflightFiber = yield* driver
      .preflight(singleEntry, tailnetRoute)
      .pipe(Effect.forkScoped);
    yield* Deferred.await(prepareStarted);
    yield* driver.invalidatePrepared!(environmentId);
    yield* Deferred.succeed(releasePrepare, undefined);
    expect(yield* Fiber.join(preflightFiber)).toBe(false);

    yield* driver.connect(singleEntry, () => Effect.void);
    expect(prepareCalls).toBe(2);
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect(
  "hedges onto a working direct socket within 5s when a relay stalls after an inconclusive HTTP check, while never dialing an explicit identity mismatch",
  () =>
    Effect.gen(function* () {
      const direct = routes[0]!;
      const relay = {
        target: new RelayConnectionTarget({
          environmentId: entry.target.environmentId,
          label: "Relay",
        }),
        profile: Option.none(),
      } satisfies ConnectionRoute;
      const relayStarted = yield* Deferred.make<void>();
      const directStarted = yield* Deferred.make<void>();
      const connection = yield* connectOverRoutes(
        { ...direct, enabled: true, alternateRoutes: [relay] },
        (route) =>
          route === direct || routeId(route) === routeId(direct)
            ? Effect.sleep("2500 millis").pipe(Effect.as<RouteCheck>("silent"))
            : Effect.succeed<RouteCheck>("unchecked"),
        (route) =>
          route.target._tag === "RelayConnectionTarget"
            ? Deferred.succeed(relayStarted, undefined).pipe(Effect.andThen(Effect.never))
            : Deferred.succeed(directStarted, undefined).pipe(Effect.as(lease)),
        () => Effect.void,
        1_200,
        "relay",
      ).pipe(Effect.forkScoped);

      yield* Deferred.await(relayStarted);
      yield* TestClock.adjust("5 seconds");
      expect(yield* Deferred.isDone(directStarted)).toBe(true);
      expect(yield* Fiber.join(connection)).toBe(lease);

      const mismatchRelayStarted = yield* Deferred.make<void>();
      const mismatchDirectStarted = yield* Deferred.make<void>();
      const mismatchConn = yield* connectOverRoutes(
        { ...direct, enabled: true, alternateRoutes: [relay] },
        (route) =>
          route === direct || routeId(route) === routeId(direct)
            ? Effect.succeed<RouteCheck>("mismatch")
            : Effect.succeed<RouteCheck>("unchecked"),
        (route) =>
          route.target._tag === "RelayConnectionTarget"
            ? Deferred.succeed(mismatchRelayStarted, undefined).pipe(Effect.andThen(Effect.never))
            : Deferred.succeed(mismatchDirectStarted, undefined).pipe(Effect.as(lease)),
        () => Effect.void,
        1_200,
        "relay",
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(mismatchRelayStarted);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Deferred.isDone(mismatchDirectStarted)).toBe(false);
      yield* Fiber.interrupt(mismatchConn);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect.each([
  {
    label: "loopback",
    httpBaseUrl: "http://127.0.0.1:3774/",
    wsBaseUrl: "ws://127.0.0.1:3774/",
  },
  {
    label: "IP-literal HTTPS",
    httpBaseUrl: "https://100.90.80.70:3774/",
    wsBaseUrl: "wss://100.90.80.70:3774/",
  },
  {
    label: "plain HTTP LAN",
    httpBaseUrl: "http://192.168.1.50:3774/",
    wsBaseUrl: "ws://192.168.1.50:3774/",
  },
])(
  "re-checks descriptor and falls back to relay when $label occupant changes after preflight even with upgrade headers",
  ({ httpBaseUrl, wsBaseUrl }) =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("desk");
      const directTarget = new BearerConnectionTarget({
        environmentId,
        label: "Tower",
        connectionId: `learned:${environmentId}:${httpBaseUrl}`,
      });
      const directRoute: ConnectionRoute = {
        target: directTarget,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: directTarget.connectionId,
            environmentId,
            label: "Tower",
            httpBaseUrl,
            wsBaseUrl,
            learned: true,
          }),
        ),
      };
      const relayRoute: ConnectionRoute = {
        target: new RelayConnectionTarget({ environmentId, label: "Tower" }),
        profile: Option.none(),
      };
      const twoRouteEntry: ConnectionCatalogEntry = {
        ...directRoute,
        enabled: true,
        alternateRoutes: [relayRoute],
      };
      let descriptorRequests = 0;
      let descriptorEnvironment = environmentId;
      const openedTargets: string[] = [];
      const prepared: PreparedConnection = {
        environmentId,
        label: "Tower",
        httpBaseUrl,
        socketUrl: `${wsBaseUrl}ws`,
        httpAuthorization: { _tag: "Bearer", token: "tok" },
        target: directTarget,
      };
      const fakeSession: RpcSession.RpcSession = {
        client: {} as WsRpcProtocolClient,
        initialConfig: Effect.succeed({
          environment: { environmentId, label: "Tower", capabilities: {} },
        } as never),
        subscribeServerConfig: () => Stream.empty,
        ready: Effect.void,
        probe: Effect.void,
        closed: Effect.never,
      };
      const fakeFetch: typeof globalThis.fetch = async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/.well-known/t3/environment")) {
          descriptorRequests += 1;
          return Response.json({
            environmentId: descriptorEnvironment,
            label: "Tower",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          });
        }
        return new Response("not found", { status: 404 });
      };
      const layer = ConnectionDriver.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            RpcHttp.layerRemoteHttpClient(fakeFetch),
            Layer.succeed(RpcSession.WebSocketUpgradeHeaders, true),
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: (route) =>
                Effect.succeed(
                  route.target._tag === "RelayConnectionTarget"
                    ? { ...prepared, target: route.target, httpAuthorization: null }
                    : prepared,
                ),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: (connection) =>
                Effect.sync(() => {
                  openedTargets.push(connection.target._tag);
                  return fakeSession;
                }),
            }),
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              authorizeDpop: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.never,
            }),
          ),
        ),
      );
      const driver = yield* ConnectionDriver.ConnectionDriver.pipe(Effect.provide(layer));
      expect(yield* driver.preflight(twoRouteEntry, directRoute)).toBe(true);
      expect(descriptorRequests).toBe(1);

      descriptorEnvironment = EnvironmentId.make("new-network-other-host");
      const connected = yield* driver.connect(twoRouteEntry, () => Effect.void);
      expect(descriptorRequests).toBe(2);
      expect(openedTargets).toEqual(["RelayConnectionTarget"]);
      expect(connected.prepared.target).toEqual(relayRoute.target);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect(
  "never reuses a cached preflight or prepare-ahead authorization for an HTTPS DNS route that skips checkRoute",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("desk");
      const tailnetUrl = "https://route.test:3774/";
      const tailnetTarget = new BearerConnectionTarget({
        environmentId,
        label: "Tower",
        connectionId: `learned:${environmentId}:https://route.test:3774`,
      });
      const tailnetRoute: ConnectionRoute = {
        target: tailnetTarget,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: tailnetTarget.connectionId,
            environmentId,
            label: "Tower",
            httpBaseUrl: tailnetUrl,
            wsBaseUrl: "wss://route.test:3774/",
            learned: true,
          }),
        ),
      };
      const twoRouteEntry: ConnectionCatalogEntry = {
        ...tailnetRoute,
        enabled: true,
        alternateRoutes: [
          {
            target: new RelayConnectionTarget({ environmentId, label: "Tower" }),
            profile: Option.none(),
          },
        ],
      };
      let descriptorRequests = 0;
      let prepareCalls = 0;
      const fakeSession: RpcSession.RpcSession = {
        client: {} as WsRpcProtocolClient,
        initialConfig: Effect.succeed({
          environment: { environmentId, label: "Tower", capabilities: {} },
        } as never),
        subscribeServerConfig: () => Stream.empty,
        ready: Effect.void,
        probe: Effect.void,
        closed: Effect.never,
      };
      const fakeFetch: typeof globalThis.fetch = async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/.well-known/t3/environment")) {
          descriptorRequests += 1;
          return Response.json({
            environmentId,
            label: "Tower",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          });
        }
        return new Response("not found", { status: 404 });
      };
      const layer = ConnectionDriver.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            RpcHttp.layerRemoteHttpClient(fakeFetch),
            Layer.succeed(RpcSession.WebSocketUpgradeHeaders, true),
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: (route) =>
                Effect.sync(() => {
                  prepareCalls += 1;
                  return {
                    environmentId,
                    label: `Tower-${prepareCalls}`,
                    httpBaseUrl: tailnetUrl,
                    socketUrl: "wss://route.test:3774/ws",
                    httpAuthorization: { _tag: "Bearer", token: `tok-${prepareCalls}` },
                    target: route.target,
                  } satisfies PreparedConnection;
                }),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: () => Effect.succeed(fakeSession),
            }),
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              authorizeDpop: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.never,
            }),
          ),
        ),
      );
      const driver = yield* ConnectionDriver.ConnectionDriver.pipe(Effect.provide(layer));
      // Preflight caches a prepared authorization; connect must still skip checkRoute AND prepare fresh.
      expect(yield* driver.preflight(twoRouteEntry, tailnetRoute)).toBe(true);
      expect(descriptorRequests).toBe(1);
      expect(prepareCalls).toBe(1);

      const fromPreflight = yield* driver.connect(twoRouteEntry, () => Effect.void);
      expect(descriptorRequests).toBe(1);
      expect(prepareCalls).toBe(2);
      expect(fromPreflight.prepared.label).toBe("Tower-2");

      // prepareAhead caches a prepared authorization; connect must still prepare fresh.
      yield* driver.prepareAhead!(twoRouteEntry, tailnetRoute);
      yield* Effect.yieldNow;
      expect(prepareCalls).toBe(3);

      const fromPrepareAhead = yield* driver.connect(twoRouteEntry, () => Effect.void);
      expect(descriptorRequests).toBe(1);
      expect(prepareCalls).toBe(4);
      expect(fromPrepareAhead.prepared.label).toBe("Tower-4");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect(
  "skips descriptor preflight for a direct E2E session-mode route even when upgrade headers are disabled (D3)",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("desk");
      const tailnetUrl = "https://mac.tailnet.ts.net:3773/";
      const directTarget = new BearerConnectionTarget({
        environmentId,
        label: "Mac",
        connectionId: "tailnet-e2e",
      });
      const directRoute: ConnectionRoute = {
        target: directTarget,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: "tailnet-e2e",
            environmentId,
            label: "Mac",
            httpBaseUrl: tailnetUrl,
            wsBaseUrl: "wss://mac.tailnet.ts.net:3773/",
            authorization: "t3-connect",
            learned: true,
          }),
        ),
      };
      const twoRouteEntry: ConnectionCatalogEntry = {
        ...directRoute,
        enabled: true,
        alternateRoutes: [
          {
            target: new RelayConnectionTarget({ environmentId, label: "Mac" }),
            profile: Option.none(),
          },
        ],
      };
      const descriptorFetches: string[] = [];
      const layer = ConnectionDriver.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            RpcHttp.layerRemoteHttpClient(async (input) => {
              descriptorFetches.push(typeof input === "string" ? input : input.toString());
              return await new Promise<Response>(() => {});
            }),
            Layer.succeed(RpcSession.WebSocketUpgradeHeaders, false),
            E2eClient.layer(
              {
                primitives: fakeMacPrimitives,
                trust: memoryTrust().trust,
                clock: realClock,
                enrolledAt: () => FAKE_ENROLLED_AT,
                openSocket: () => {
                  throw new Error("unused");
                },
                client: { surface: "web", appVersion: "0.0.0-test", os: "macos" },
              },
              fetch,
            ),
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: (route) =>
                Effect.succeed({
                  environmentId,
                  label: "Mac",
                  httpBaseUrl: tailnetUrl,
                  socketUrl: "wss://mac.tailnet.ts.net:3773/ws",
                  httpAuthorization: null,
                  target: route.target,
                } satisfies PreparedConnection),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: () =>
                Effect.succeed({
                  client: {} as WsRpcProtocolClient,
                  initialConfig: Effect.succeed({
                    environment: { environmentId, label: "Mac", capabilities: {} },
                  } as never),
                  subscribeServerConfig: () => Stream.empty,
                  ready: Effect.void,
                  probe: Effect.void,
                  closed: Effect.never,
                }),
            }),
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              authorizeDpop: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.never,
            }),
          ),
        ),
      );
      const driver = yield* ConnectionDriver.ConnectionDriver.pipe(Effect.provide(layer));
      const connected = yield* driver.connect(twoRouteEntry, () => Effect.void);
      expect(connected.prepared.target).toEqual(directTarget);
      expect(descriptorFetches).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect(
  "enforces orchestration protocol compatibility in openRoute when skipDescriptor is preserved",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("desk");
      const tailnetTarget = new BearerConnectionTarget({
        environmentId,
        label: "Mac",
        connectionId: "tailnet",
      });
      const singleEntry: ConnectionCatalogEntry = {
        target: tailnetTarget,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: "tailnet",
            environmentId,
            label: "Mac",
            httpBaseUrl: "https://mac.tailnet.ts.net:3773/",
            wsBaseUrl: "wss://mac.tailnet.ts.net:3773/",
          }),
        ),
        enabled: true,
      };
      const layer = ConnectionDriver.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            RpcHttp.layerRemoteHttpClient(fetch),
            Layer.succeed(RpcSession.WebSocketUpgradeHeaders, true),
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: (route) =>
                Effect.succeed({
                  environmentId,
                  label: "Mac",
                  httpBaseUrl: "https://mac.tailnet.ts.net:3773/",
                  socketUrl: "wss://mac.tailnet.ts.net:3773/ws",
                  httpAuthorization: { _tag: "Bearer", token: "tok" },
                  target: route.target,
                  skipDescriptor: true,
                } satisfies PreparedConnection),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: () =>
                Effect.succeed({
                  client: {} as WsRpcProtocolClient,
                  initialConfig: Effect.succeed({
                    environment: {
                      environmentId,
                      label: "Mac",
                      orchestrationProtocolVersion: 1,
                      capabilities: {},
                    },
                  } as never),
                  subscribeServerConfig: () => Stream.empty,
                  ready: Effect.void,
                  probe: Effect.void,
                  closed: Effect.never,
                }),
            }),
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              authorizeDpop: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.never,
            }),
          ),
        ),
      );
      const driver = yield* ConnectionDriver.ConnectionDriver.pipe(Effect.provide(layer));
      const failure = yield* Effect.flip(driver.connect(singleEntry, () => Effect.void));
      expect(failure._tag).toBe("ConnectionBlockedError");
      expect(failure.reason).toBe("unsupported");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect(
  "interrupts an in-flight prepare-ahead fiber when connecting over a route that skips checkRoute (D4)",
  () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("desk");
      const tailnetUrl = "https://route.test:3774/";
      const tailnetTarget = new BearerConnectionTarget({
        environmentId,
        label: "Tower",
        connectionId: `learned:${environmentId}:https://route.test:3774`,
      });
      const tailnetRoute: ConnectionRoute = {
        target: tailnetTarget,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId: tailnetTarget.connectionId,
            environmentId,
            label: "Tower",
            httpBaseUrl: tailnetUrl,
            wsBaseUrl: "wss://route.test:3774/",
            learned: true,
          }),
        ),
      };
      const singleEntry: ConnectionCatalogEntry = {
        ...tailnetRoute,
        enabled: true,
      };
      const aheadStarted = yield* Deferred.make<void>();
      const aheadInterrupted = yield* Deferred.make<void>();
      let prepareCalls = 0;
      const layer = ConnectionDriver.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            RpcHttp.layerRemoteHttpClient(fetch),
            Layer.succeed(RpcSession.WebSocketUpgradeHeaders, true),
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: (route) =>
                Effect.suspend(() => {
                  prepareCalls += 1;
                  if (prepareCalls === 1) {
                    return Deferred.succeed(aheadStarted, undefined).pipe(
                      Effect.andThen(Effect.never),
                      Effect.onInterrupt(() =>
                        Deferred.succeed(aheadInterrupted, undefined).pipe(Effect.asVoid),
                      ),
                    );
                  }
                  return Effect.succeed({
                    environmentId,
                    label: "Tower",
                    httpBaseUrl: tailnetUrl,
                    socketUrl: "wss://route.test:3774/ws",
                    httpAuthorization: { _tag: "Bearer", token: "fresh" },
                    target: route.target,
                  } satisfies PreparedConnection);
                }),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: () =>
                Effect.succeed({
                  client: {} as WsRpcProtocolClient,
                  initialConfig: Effect.succeed({
                    environment: { environmentId, label: "Tower", capabilities: {} },
                  } as never),
                  subscribeServerConfig: () => Stream.empty,
                  ready: Effect.void,
                  probe: Effect.void,
                  closed: Effect.never,
                }),
            }),
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              authorizeDpop: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.never,
            }),
          ),
        ),
      );
      const driver = yield* ConnectionDriver.ConnectionDriver.pipe(Effect.provide(layer));
      yield* driver.prepareAhead!(singleEntry, tailnetRoute);
      yield* Deferred.await(aheadStarted);

      yield* driver.connect(singleEntry, () => Effect.void);
      yield* Deferred.await(aheadInterrupted);
      expect(prepareCalls).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);
