// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Uses Node Readable and real Node HTTP server for end-to-end revocation deadlock check.
import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";
import * as NodeZlib from "node:zlib";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
} from "@t3tools/shared/e2e/noise";
import {
  createStreamSession,
  type ControlMessage,
  type EncryptedStream,
  type ResponseHead,
} from "@t3tools/shared/e2e/streams";
import { startCpuTimer } from "@t3tools/shared/testing/cpuTime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as Config from "../config.ts";
import * as DeviceHubProxy from "../device/DeviceHubProxy.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import {
  layerRouteGuard,
  registerRoute,
  ROUTE_ENTRIES,
  ROUTE_REGISTRATIONS,
  RouteGate,
  type RouteMethod,
  type RouteRegistration,
} from "../http/routeRegistry.ts";
// Registers the preview dispatch, so its entries are told apart here as in the server.
import "../preview/ServerBrowserStream.ts";
import * as Devices from "./E2eDeviceStore.ts";
import * as Enrollment from "./E2eEnrollment.ts";
import { INNER_METHODS, innerPathProblem, makeInnerHttp, pseudoOrigin } from "./E2eHttp.ts";
import { E2E_SOCKET_PATH, HalfOpenTables, serveE2eSocket } from "./E2eSocket.ts";

const E2E_SESSION: EnvironmentAuth.AuthenticatedSession = {
  sessionId: AuthSessionId.make("e2e-device:review-1"),
  subject: "e2e-device:review-1",
  method: "bearer-access-token",
  scopes: AuthStandardClientScopes,
};

const NEVER_INVALIDATED = { await: Effect.never };

interface FakeStream {
  readonly stream: EncryptedStream;
  readonly responses: Array<{ readonly head: ResponseHead; readonly fin: boolean }>;
  readonly bodies: Array<{ readonly bytes: Uint8Array; readonly fin: boolean }>;
  readonly resets: number[];
  readonly consumed: number[];
  readonly done: Deferred.Deferred<void>;
  readonly releaseBody: () => void;
}

const makeFakeStream = (id: number, options: { readonly stallBody?: boolean } = {}): FakeStream => {
  const responses: Array<{ readonly head: ResponseHead; readonly fin: boolean }> = [];
  const bodies: Array<{ readonly bytes: Uint8Array; readonly fin: boolean }> = [];
  const resets: number[] = [];
  const consumed: number[] = [];
  const done = Deferred.makeUnsafe<void>();
  let rejectStalled: ((err: Error) => void) | undefined;
  const finish = () => {
    Deferred.doneUnsafe(done, Effect.void);
  };
  const stream: EncryptedStream = {
    id,
    respond: async (head, fin = false) => {
      responses.push({ head, fin });
      if (fin) finish();
    },
    writeBody: async (bytes, fin = false) => {
      if (options.stallBody) {
        return new Promise<void>((_resolve, reject) => {
          rejectStalled = reject;
        });
      }
      bodies.push({ bytes: Uint8Array.from(bytes), fin });
      if (fin) finish();
    },
    consume: (bytes) => {
      consumed.push(bytes);
    },
    writeMessage: async () => {
      throw new Error("unused");
    },
    closeSocket: async () => {
      throw new Error("unused");
    },
    reset: (reason = 1) => {
      resets.push(reason);
      finish();
    },
  };
  return {
    stream,
    responses,
    bodies,
    resets,
    consumed,
    done,
    releaseBody: () => rejectStalled?.(new Error("closed")),
  };
};

// Route layers carry the router's phantom request types; their services come
// from each test's own context.
/** What the device hub's handler reads; nothing here reaches a device. */
const deviceHubServices = Layer.mergeAll(
  Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    authenticateWebSocketUpgrade: () => Effect.succeed(E2E_SESSION),
  }),
  Layer.mock(SessionStore.SessionStore)({
    cookieName: "fixture-cookie",
    legacyCookieName: undefined,
    awaitInvalidation: () => Effect.never,
  }),
  Layer.mock(DeviceService.DeviceService)({ currentReadiness: () => Effect.succeed(null) }),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("Unexpected outbound request")),
  ),
);

const buildRouter = <R>(routes: Layer.Layer<never, never, R>) =>
  Effect.gen(function* () {
    const router = yield* HttpRouter.make;
    yield* Layer.build(
      (routes as unknown as Layer.Layer<never, never, HttpRouter.HttpRouter>).pipe(
        Layer.provide(Layer.succeed(HttpRouter.HttpRouter, router)),
      ),
    );
    return router;
  });

it.live(
  "R1-H1: answersInside rejects methods outside entry.methods (DELETE/PUT/PATCH on mutable device-hub routes)",
  () => {
    const readinessCalls: Array<string | undefined> = [];
    return Effect.scoped(
      Effect.gen(function* () {
        const router = yield* buildRouter(DeviceHubProxy.layer);
        const run = yield* FiberSet.makeRuntime<
          | EnvironmentAuth.EnvironmentAuth
          | SessionStore.SessionStore
          | DeviceService.DeviceService
          | HttpClient.HttpClient,
          void,
          never
        >();
        const inner = makeInnerHttp({
          router,
          environmentId: "review-1",
          session: E2E_SESSION,
          invalidation: NEVER_INVALIDATED,
          run: (effect) => run(effect),
        });

        for (const [index, [method, path]] of (
          [
            ["DELETE", "/api/device-hub/vendor/serve-emu/api/fold"],
            ["PUT", "/api/device-hub/vendor/serve-emu/api/fold"],
            ["PATCH", "/api/device-hub/vendor/serve-sim/api/screenshot"],
          ] as const
        ).entries()) {
          const fake = makeFakeStream(index * 2 + 1);
          inner.request(fake.stream, { m: method, p: path, h: [], ws: false }, true);
          yield* Deferred.await(fake.done);
          expect(fake.responses[0]?.head.s, `${method} ${path}`).toBe(404);
        }
        expect(readinessCalls).toEqual([]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(EnvironmentAuth.EnvironmentAuth)({
              authenticateWebSocketUpgrade: () => Effect.succeed(E2E_SESSION),
            }),
            Layer.mock(SessionStore.SessionStore)({
              cookieName: "fixture-cookie",
              legacyCookieName: undefined,
              awaitInvalidation: () => Effect.void,
            }),
            Layer.mock(DeviceService.DeviceService)({
              currentReadiness: (hostId) =>
                Effect.sync(() => {
                  readinessCalls.push(hostId);
                  return null;
                }),
            }),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("Unexpected outbound request")),
            ),
          ),
        ),
      ),
    );
  },
);

it.live(
  "R1-H2: draining 40,000 1-byte BODY records queued inside one 256 KiB stream window is linear, not O(N^2)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const startReading = yield* Deferred.make<void>();
        let drainMs = 0;
        let totalBytes = 0;
        const route = HttpRouter.add(
          "POST",
          "/api/observability/v1/traces",
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            yield* Deferred.await(startReading);
            const spent = startCpuTimer();
            yield* Stream.runForEach(request.stream, (chunk) =>
              Effect.sync(() => {
                totalBytes += chunk.length;
              }),
            );
            drainMs = spent();
            return HttpServerResponse.text("ok");
          }),
        );
        const router = yield* buildRouter(route);
        const run = yield* FiberSet.makeRuntime<never, void, never>();
        const inner = makeInnerHttp({
          router,
          environmentId: "review-1",
          session: E2E_SESSION,
          invalidation: NEVER_INVALIDATED,
          run: (effect) => run(effect),
        });

        const fake = makeFakeStream(1);
        inner.request(
          fake.stream,
          { m: "POST", p: "/api/observability/v1/traces", h: [], ws: false },
          false,
        );
        const count = 40_000;
        const oneByte = new Uint8Array([0x61]);
        for (let i = 0; i < count; i++) {
          inner.body(fake.stream, oneByte, i === count - 1);
        }
        yield* Deferred.succeed(startReading, undefined);
        yield* Deferred.await(fake.done);

        expect(fake.responses[0]?.head.s).toBe(200);
        expect(totalBytes).toBe(count);
        // With an O(1) FIFO queue, draining 40,000 chunks takes <100 ms; Array.shift() takes ~1,000 ms (and 262,144 chunks takes minutes).
        expect(drainMs).toBeLessThan(300);
      }),
    ),
  30_000,
);

/**
 * A real session whose response is stalled on stream credit, then ended by its
 * RPC session finishing or by server shutdown (ruling on R1-H3: the scope, the
 * socket and the shutdown all complete).
 */
const stalledSessionEnds = (end: "rpc" | "shutdown") =>
  Effect.scoped(
    Effect.gen(function* () {
      const primitives = nodeNoisePrimitives;
      const environmentId = EnvironmentId.make("review-deadlock");
      const encoder = new TextEncoder();
      const endRpc = yield* Deferred.make<void>();
      const sessionScopeExited = yield* Deferred.make<void>();
      let nodeServer: NodeHttp.Server | undefined;
      const config = Config.layerTest(process.cwd(), { prefix: "t3-e2e-http-r1-" }).pipe(
        Layer.provide(NodeServices.layer),
      );
      const bigRoute = HttpRouter.add(
        "POST",
        "/api/observability/v1/traces",
        Effect.succeed(
          HttpServerResponse.uint8Array(new Uint8Array(1024 * 1024), {
            contentType: "application/octet-stream",
          }),
        ),
      );
      const e2eRoute = Layer.effectDiscard(
        Effect.gen(function* () {
          const router = yield* HttpRouter.HttpRouter;
          yield* router.add(
            "GET",
            E2E_SOCKET_PATH,
            serveE2eSocket({
              tables: new HalfOpenTables(),
              serveRpc: () => Deferred.await(endRpc),
              router,
            }).pipe(
              Effect.ensuring(Deferred.succeed(sessionScopeExited, undefined).pipe(Effect.asVoid)),
            ),
          );
        }),
      );
      // Separate server scope so a reproduced deadlock cannot hang the test runner's teardown.
      const serverScope = yield* Scope.make();
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          nodeServer?.closeAllConnections();
          nodeServer?.close();
          // Fork the close so a deadlocked session fiber cannot block the test runner's teardown.
          const closing = yield* Effect.forkDetach(Scope.close(serverScope, Exit.void));
          yield* Fiber.await(closing).pipe(Effect.timeoutOption("500 millis"));
        }),
      );
      const configContext = yield* Layer.build(config);
      const services = yield* Layer.buildWithScope(
        HttpRouter.serve(Layer.mergeAll(e2eRoute, bigRoute), {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provideMerge(Enrollment.layer),
          Layer.provideMerge(Devices.layer),
          Layer.provideMerge(Secrets.layer),
          Layer.provideMerge(
            NodeHttpServer.layer(
              () => {
                nodeServer = NodeHttp.createServer();
                return nodeServer;
              },
              {
                port: 0,
                host: "127.0.0.1",
                gracefulShutdownTimeout: 0,
              },
            ),
          ),
          Layer.provideMerge(
            Layer.succeed(Environment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(environmentId),
              getDescriptor: Effect.die("unused"),
            }),
          ),
          Layer.provideMerge(Layer.succeedContext(configContext)),
          Layer.provideMerge(NodeServices.layer),
        ),
        serverScope,
      );
      const address = Context.get(services, HttpServer.HttpServer).address;
      if (!("port" in address)) return yield* Effect.die("Expected TCP port");
      const store = Context.get(services, Devices.E2eDeviceStore);
      const serverKey = yield* store
        .withIdentity((identity) => identity.publicKey())
        .pipe(Effect.orDie);
      const identity = new NoiseIdentity(primitives, primitives.randomBytes(32));
      yield* store
        .addDevice(
          identity.publicKey(),
          { label: "Stalled client", kind: "ios", enrolledVia: "key" },
          { hasLiveGrant: () => false },
        )
        .pipe(Effect.orDie);

      // Open a real E2E session and stall stream 1 by withholding stream credit while session credit flows.
      const stalled = yield* Deferred.make<void>();
      const ws = new WebSocket(`ws://127.0.0.1:${address.port}${E2E_SOCKET_PATH}`);
      ws.binaryType = "arraybuffer";
      yield* Effect.addFinalizer(() => Effect.sync(() => ws.close()));
      const inbox: Uint8Array[] = [];
      let wake: (() => void) | undefined;
      let deliver: ((bytes: Uint8Array) => void) | undefined;
      ws.addEventListener("message", (event) => {
        const bytes = new Uint8Array(event.data as ArrayBuffer);
        if (deliver) deliver(bytes);
        else inbox.push(bytes);
        wake?.();
      });
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            ws.addEventListener("open", () => resolve());
            ws.addEventListener("error", (err) => reject(err));
          }),
      );
      const next = async () => {
        while (inbox.length === 0) await new Promise<void>((resolve) => (wake = resolve));
        return inbox.shift()!;
      };
      const handshake = createNoiseHandshake(primitives, {
        role: "initiator",
        identity,
        prologue: sshCodeNoisePrologue("XX", environmentId),
        expectedRemoteStaticKey: serverKey,
        pattern: "XX",
      });
      const prefix = (bytes: ReadonlyArray<number>, data: Uint8Array) => {
        const out = new Uint8Array(bytes.length + data.length);
        out.set(bytes);
        out.set(data, bytes.length);
        return out;
      };
      yield* Effect.promise(async () => {
        ws.send(prefix([0x54, 0x33, 0x45, 0x32, 1, 1], await handshake.writeMessage()));
        await handshake.readMessage((await next()).subarray(1));
        const payload = {
          v: 1,
          vmax: 1,
          op: ORCHESTRATION_PROTOCOL_VERSION,
          client: { surface: "mobile", appVersion: "fixture" },
        };
        ws.send(prefix([3], await handshake.writeMessage(encoder.encode(JSON.stringify(payload)))));
      });
      const finished = yield* Effect.promise(() => handshake.finish());
      handshake.close();
      if (finished.state !== "ready") return yield* Effect.die("Handshake failed");

      let readyResolve!: () => void;
      const ready = new Promise<void>((resolve) => (readyResolve = resolve));
      let receivedBytes = 0;
      let stalledStream: EncryptedStream | undefined;
      const session = createStreamSession({
        role: "client",
        transport: finished.result.transport,
        clock: {
          now: () => performance.now(),
          schedule: (delay, fn) => {
            const timer = setTimeout(fn, delay);
            return () => clearTimeout(timer);
          },
        },
        sendCiphertext: (bytes) => ws.send(bytes),
        onEvent: (event) => {
          if (event.type === "control" && (event.message as ControlMessage).t === "ready") {
            readyResolve();
          } else if (event.type === "body") {
            // Withhold stream credit (do NOT call event.stream.consume) so server blocks in writeBody.
            stalledStream = event.stream;
            receivedBytes += event.bytes.length;
            if (receivedBytes >= 256 * 1024) {
              Deferred.doneUnsafe(stalled, Effect.void);
            }
          }
        },
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => session.close()));
      deliver = (bytes) => session.receiveCiphertext(bytes);
      for (const bytes of inbox.splice(0)) session.receiveCiphertext(bytes);
      yield* Effect.promise(() => ready);

      yield* Effect.promise(() =>
        session.openStream(
          { m: "POST", p: "/api/observability/v1/traces", h: [], ws: false },
          { fin: true },
        ),
      );
      yield* Deferred.await(stalled);
      // Let the final session-window CREDIT drain so the server writer is idle (blocked only on stream txCredit).
      yield* Effect.sleep("50 millis");

      // End the session while the HTTP response is stalled on stream credit:
      // FiberSet's finalizer (registered after session.close) tries to interrupt the uninterruptible
      // writeResponse fiber before session.close() can run to reject writeBody().
      const socketClosed = new Promise<boolean>((resolve) => {
        ws.addEventListener("close", () => resolve(true));
        setTimeout(() => resolve(false), 3_000);
      });
      const shutdown =
        end === "rpc" ? undefined : yield* Effect.forkDetach(Scope.close(serverScope, Exit.void));
      if (end === "rpc") yield* Deferred.succeed(endRpc, undefined);

      const exited = yield* Deferred.await(sessionScopeExited).pipe(
        Effect.timeoutOption("30 seconds"),
      );
      const closedSocket = yield* Effect.promise(() => socketClosed);
      // The whole server stops too, with nothing left waiting on the stalled response.
      const stopped = yield* (
        shutdown ? Fiber.await(shutdown) : Scope.close(serverScope, Exit.void)
      ).pipe(Effect.timeoutOption("30 seconds"));
      stalledStream?.reset(1);
      ws.close();
      session.close();
      expect(Option.isSome(exited)).toBe(true);
      expect(closedSocket).toBe(true);
      expect(Option.isSome(stopped)).toBe(true);
    }),
  );

it.live(
  "R1-H3: E2E session teardown does not deadlock when an inner HTTP response is stalled on stream credit",
  () => stalledSessionEnds("rpc"),
  30_000,
);

it.live(
  "R1-H3: server shutdown completes while an inner HTTP response is stalled on stream credit",
  () => stalledSessionEnds("shutdown"),
  30_000,
);

it.live(
  "R1-M1: GET with non-zero content-length and fin=false is refused before dispatching the route",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let reached = false;
        const route = HttpRouter.add(
          "GET",
          "/.well-known/t3/environment",
          Effect.sync(() => {
            reached = true;
            return HttpServerResponse.text("ok");
          }),
        );
        const router = yield* buildRouter(route);
        const run = yield* FiberSet.makeRuntime<never, void, never>();
        const inner = makeInnerHttp({
          router,
          environmentId: "review-1",
          session: E2E_SESSION,
          invalidation: NEVER_INVALIDATED,
          run: (effect) => run(effect),
        });

        const fake = makeFakeStream(1);
        inner.request(
          fake.stream,
          {
            m: "GET",
            p: "/.well-known/t3/environment",
            h: [["content-length", "5"]],
            ws: false,
          },
          false,
        );
        yield* Deferred.await(fake.done);

        expect(reached).toBe(false);
        const refused = fake.responses[0]?.head.s === 400 || fake.resets[0] === 3;
        expect(refused).toBe(true);
      }),
    ),
);

it.live(
  "R1-M2: an inner request never falls through to a denied GET * route when router config differs from replayRouter",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let deniedReached = false;
        const routes = Layer.mergeAll(
          HttpRouter.add(
            "GET",
            "/api/orchestration/threads/:threadId",
            HttpServerResponse.text("allowed-thread"),
          ),
          HttpRouter.add(
            "GET",
            "*",
            Effect.sync(() => {
              deniedReached = true;
              return HttpServerResponse.text("denied-static-reached");
            }),
          ),
        );
        // Default HttpRouter.make uses maxParamLength: 100 (same as E2eHttp.test.ts), while
        // routeRegistry.ts's replayRouter hardcodes 512.
        const router = yield* buildRouter(routes);
        const run = yield* FiberSet.makeRuntime<never, void, never>();
        const inner = makeInnerHttp({
          router,
          environmentId: "review-1",
          session: E2E_SESSION,
          invalidation: NEVER_INVALIDATED,
          run: (effect) => run(effect),
        });

        const fake = makeFakeStream(1);
        inner.request(
          fake.stream,
          { m: "GET", p: `/api/orchestration/threads/${"a".repeat(120)}`, h: [], ws: false },
          true,
        );
        yield* Deferred.await(fake.done);

        expect(deniedReached).toBe(false);
      }),
    ),
);

it.live(
  "R1-M3: interrupting writeResponse while stalled on stream credit completes promptly without hanging",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const route = HttpRouter.add(
          "GET",
          "/.well-known/t3/environment",
          HttpServerResponse.text("a".repeat(2048)),
        );
        const router = yield* buildRouter(route);
        const fibers: Array<Fiber.Fiber<void>> = [];
        const run = yield* FiberSet.makeRuntime<never, void, never>();
        const inner = makeInnerHttp({
          router,
          environmentId: "review-1",
          session: E2E_SESSION,
          invalidation: NEVER_INVALIDATED,
          run: (effect) => {
            const fiber = run(effect);
            fibers.push(fiber);
            return fiber;
          },
        });

        const fake = makeFakeStream(1, { stallBody: true });
        inner.request(
          fake.stream,
          { m: "GET", p: "/.well-known/t3/environment", h: [], ws: false },
          true,
        );
        while (fake.responses.length === 0) {
          yield* Effect.yieldNow;
        }
        const interrupted = yield* Fiber.interrupt(fibers[0]!).pipe(
          Effect.timeoutOption("30 seconds"),
        );
        // Unblock the stalled write so the test scope can close even when the bug reproduces.
        fake.releaseBody();

        expect(Option.isSome(interrupted)).toBe(true);
        expect(fake.resets).toEqual([]);
      }),
    ),
);

it.live(
  "R1-L1a: rejecting a non-identity content-encoding with 502 destroys a Raw Readable body instead of leaking it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const raw = new NodeStream.Readable({ read() {} });
        const route = HttpRouter.add(
          "GET",
          "/.well-known/t3/environment",
          HttpServerResponse.raw(raw, {
            headers: { "content-encoding": "gzip", "content-type": "text/plain" },
          }),
        );
        const router = yield* buildRouter(route);
        const run = yield* FiberSet.makeRuntime<never, void, never>();
        const inner = makeInnerHttp({
          router,
          environmentId: "review-1",
          session: E2E_SESSION,
          invalidation: NEVER_INVALIDATED,
          run: (effect) => run(effect),
        });

        const fake = makeFakeStream(1);
        inner.request(
          fake.stream,
          { m: "GET", p: "/.well-known/t3/environment", h: [], ws: false },
          true,
        );
        yield* Deferred.await(fake.done);

        expect(fake.responses[0]?.head.s).toBe(502);
        expect(raw.destroyed).toBe(true);
        raw.destroy();
      }),
    ),
);

it.live(
  "R1-L1b: writeResponse honors Cache-Control: no-transform and Content-Encoding: identity compression opt-outs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const body = "a".repeat(2048);
        const route = HttpRouter.add(
          "GET",
          "/.well-known/t3/environment",
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const mode = new URL(request.url, "http://x").searchParams.get("mode");
            return HttpServerResponse.text(body, {
              headers:
                mode === "identity"
                  ? { "content-encoding": "identity" }
                  : { "cache-control": "no-store, no-transform" },
            });
          }),
        );
        const router = yield* buildRouter(route);
        const run = yield* FiberSet.makeRuntime<never, void, never>();
        const inner = makeInnerHttp({
          router,
          environmentId: "review-1",
          session: E2E_SESSION,
          invalidation: NEVER_INVALIDATED,
          run: (effect) => run(effect),
        });

        for (const [index, mode] of (["no-transform", "identity"] as const).entries()) {
          const fake = makeFakeStream(index * 2 + 1);
          inner.request(
            fake.stream,
            { m: "GET", p: `/.well-known/t3/environment?mode=${mode}`, h: [], ws: false },
            true,
          );
          yield* Deferred.await(fake.done);
          expect(fake.responses[0]?.head.z, mode).toBe(false);
        }
      }),
    ),
);

it("R1-L2: pseudoOrigin produces a valid URL even for xn-- environment IDs", () => {
  expect(
    innerPathProblem("/api/orchestration/shell", pseudoOrigin("xn--zzzzzzzz")),
  ).toBeUndefined();
});

// --- Follow-up tests from the review's rulings ----------------------------------

/** A path an entry's pattern matches: `:param` and a trailing `*` filled in. */
const concretePath = (pattern: string) => pattern.replace(/:[A-Za-z]+/g, "p1").replace(/\*$/, "x");

/**
 * A router with exactly the registry's installs, each answering 200 and
 * recording that it ran, so the inner gate (not the router) decides.
 */
const registryRouter = (reached: string[]) => {
  const stub = (label: string) =>
    Effect.sync(() => {
      reached.push(label);
      return HttpServerResponse.text("reached");
    });
  const routes: Array<Layer.Layer<never, never, HttpRouter.HttpRouter>> = [];
  for (const registration of Object.values(
    ROUTE_REGISTRATIONS,
  ) as ReadonlyArray<RouteRegistration>) {
    if (registration.listener !== "main") continue;
    for (const route of registration.routes ?? []) {
      routes.push(
        HttpRouter.add(route.method, route.path as "/x", stub(`${route.method} ${route.path}`)),
      );
    }
  }
  for (const entry of ROUTE_ENTRIES) {
    if (entry.registration !== "environmentHttpApi") continue;
    for (const method of entry.methods) {
      if (method !== "HEAD") {
        routes.push(
          HttpRouter.add(method as "GET", entry.path as "/x", stub(`${method} ${entry.path}`)),
        );
      }
    }
  }
  return buildRouter(
    Layer.mergeAll(...(routes as [Layer.Layer<never, never, HttpRouter.HttpRouter>])),
  );
};

const innerOver = (router: HttpRouter.HttpRouter, routerConfig?: { maxParamLength: number }) =>
  Effect.gen(function* () {
    const run = yield* FiberSet.makeRuntime<never, void, never>();
    return makeInnerHttp({
      router,
      ...(routerConfig ? { routerConfig } : {}),
      environmentId: "review-1",
      session: E2E_SESSION,
      invalidation: NEVER_INVALIDATED,
      run: (effect) => run(effect),
    });
  });

let nextStreamId = 1;
const ask = (
  inner: ReturnType<typeof makeInnerHttp>,
  m: string,
  p: string,
  h: ReadonlyArray<readonly [string, string]> = [],
) =>
  Effect.gen(function* () {
    const fake = makeFakeStream((nextStreamId += 2));
    inner.request(fake.stream, { m, p, h: h.map(([k, v]) => [k, v] as const), ws: false }, true);
    yield* Deferred.await(fake.done);
    return fake;
  });

it.live(
  "R1-H1 walk: no inner-reachable entry answers a method it does not list",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const reached: string[] = [];
        const inner = yield* innerOver(yield* registryRouter(reached));
        const reachable = ROUTE_ENTRIES.filter(
          (entry) =>
            entry.inner === "allowed" &&
            entry.transport === "session" &&
            entry.upgrade === undefined,
        );
        expect(reachable.length).toBeGreaterThan(20);
        let refused = 0;
        for (const entry of reachable) {
          const path = concretePath(entry.path);
          // Control: a listed method reaches the stub, so a refusal below is the gate's.
          reached.length = 0;
          const listed = yield* ask(inner, entry.methods[0]!, path);
          expect(listed.responses[0]?.head.s, `${entry.id} ${entry.methods[0]}`).toBe(200);
          for (const method of INNER_METHODS) {
            // Another entry can own the same path for a method of its own.
            const listing = reachable.filter((other) => other.path === entry.path);
            if (listing.some((other) => other.methods.includes(method as RouteMethod))) continue;
            reached.length = 0;
            const fake = yield* ask(inner, method, path);
            expect(fake.responses[0]?.head.s, `${entry.id} ${method}`).toBe(404);
            expect(reached, `${entry.id} ${method}`).toEqual([]);
            refused++;
          }
        }
        expect(refused).toBeGreaterThan(50);
      }).pipe(Effect.provide(deviceHubServices)),
    ),
  60_000,
);

it.live(
  "bug: a channel or upgrade-only entry answers inside the main session (transport and upgrade guards)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const reached: string[] = [];
        const inner = yield* innerOver(yield* registryRouter(reached));
        const entries = ROUTE_ENTRIES.filter(
          (entry) =>
            entry.inner === "allowed" &&
            (entry.transport === "channel" || entry.upgrade === "required"),
        );
        expect(entries.map((entry) => entry.id)).toContain("deviceHub.simEventLogEvents");
        expect(entries.map((entry) => entry.id)).toContain("deviceHub.devicesSocket");
        for (const entry of entries) {
          const fake = yield* ask(inner, "GET", concretePath(entry.path));
          expect(fake.responses[0]?.head.s, entry.id).toBe(404);
        }
        expect(reached).toEqual([]);
      }).pipe(Effect.provide(deviceHubServices)),
    ),
  60_000,
);

it.live(
  "R1-M2 dispatch check: behind the route guard, a route other than the matched entry never runs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let deniedReached = 0;
        const routes = Layer.mergeAll(
          registerRoute(
            "environmentHttpApi",
            "GET",
            "/api/orchestration/threads/:threadId",
            HttpServerResponse.text("thread"),
          ),
          registerRoute(
            "staticAndDev",
            "GET",
            "*",
            Effect.sync(() => {
              deniedReached++;
              return HttpServerResponse.text("denied-static-reached");
            }),
          ),
        );
        const path = `/api/orchestration/threads/${"a".repeat(120)}`;
        // The router (Effect's default, 100) and the registry match (512) are
        // made to disagree on purpose.
        const plain = yield* buildRouter(routes);
        const unguarded = yield* innerOver(plain, { maxParamLength: 512 });
        yield* ask(unguarded, "GET", path);
        // Control: without the guard the mismatch would run the denied route.
        expect(deniedReached).toBe(1);

        const real = yield* HttpRouter.make;
        const guardedContext = yield* Layer.build(
          layerRouteGuard.pipe(
            Layer.provide(Layer.succeed(HttpRouter.HttpRouter, real)),
            Layer.provide(Layer.succeed(RouteGate, { mode: "observe" as const })),
          ),
        );
        const guarded = Context.get(guardedContext, HttpRouter.HttpRouter);
        yield* Layer.build(
          (routes as unknown as Layer.Layer<never, never, HttpRouter.HttpRouter>).pipe(
            Layer.provide(Layer.succeed(HttpRouter.HttpRouter, guarded)),
          ),
        );
        const checked = yield* innerOver(guarded, { maxParamLength: 512 });
        const fake = yield* ask(checked, "GET", path);
        expect(fake.responses[0]?.head.s).toBe(404);
        expect(deniedReached).toBe(1);
      }),
    ),
);

/** A route answering a body whose real length or declared length the test picks. */
const lengthRouter = Effect.suspend(() =>
  buildRouter(
    HttpRouter.add(
      "POST",
      "/api/observability/v1/traces",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const query = new URL(request.url, "http://x").searchParams;
        const actual = Number(query.get("actual"));
        const type = query.get("type") ?? "text/plain";
        const declared = query.get("declared");
        const bytes = new Uint8Array(actual).fill(0x61);
        return declared === null
          ? HttpServerResponse.uint8Array(bytes, { contentType: type })
          : HttpServerResponse.stream(Stream.make(bytes), {
              contentType: type,
              contentLength: Number(declared),
            });
      }),
    ),
  ),
);

it.live(
  "bug: a body that differs from its declared length is reset (5), never a short or padded FIN, z or not",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const inner = yield* innerOver(yield* lengthRouter);
        for (const [actual, declared, type] of [
          [50, 100, "application/octet-stream"],
          [150, 100, "application/octet-stream"],
          [1500, 2000, "text/plain"],
          [2500, 2000, "text/plain"],
        ] as const) {
          const fake = yield* ask(
            inner,
            "POST",
            `/api/observability/v1/traces?actual=${actual}&declared=${declared}&type=${type}`,
          );
          const label = `${actual}/${declared} ${type}`;
          expect(fake.resets, label).toEqual([5]);
          expect(
            fake.bodies.some((body) => body.fin),
            label,
          ).toBe(false);
        }
      }),
    ),
  30_000,
);

it.live(
  "compresses exactly from 1 KiB to 32 MiB of known-length text",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const inner = yield* innerOver(yield* lengthRouter);
        for (const [size, z] of [
          [1023, false],
          [1024, true],
          [32 * 1024 * 1024, true],
          [32 * 1024 * 1024 + 1, false],
        ] as const) {
          const fake = yield* ask(inner, "POST", `/api/observability/v1/traces?actual=${size}`);
          const head = fake.responses[0]?.head;
          expect(head?.z, String(size)).toBe(z);
          if (z) {
            expect(head?.ul).toBe(size);
            expect(head?.h?.some(([name]) => name === "content-length")).toBe(false);
            const out = NodeZlib.inflateRawSync(
              Buffer.concat(fake.bodies.map((body) => body.bytes)),
            );
            expect(out.length).toBe(size);
          } else {
            expect(head?.h).toContainEqual(["content-length", String(size)]);
            expect(fake.bodies.reduce((sum, body) => sum + body.bytes.length, 0)).toBe(size);
          }
        }
      }),
    ),
  60_000,
);

it.live("attack: malformed allowed request headers get 400 before any route runs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const reached: string[] = [];
      const inner = yield* innerOver(yield* registryRouter(reached));
      for (const h of [
        [["accept", "a\r\nx-t3-relay: forged"]],
        [["accept", "a\nb"]],
        [["range", "bytes=0-1\u0000"]],
        [
          ["content-length", "1"],
          ["content-length", "1"],
        ],
        [["content-length", "abc"]],
        [["content-length", "-1"]],
        [["content-length", "1e3"]],
      ] as ReadonlyArray<ReadonlyArray<readonly [string, string]>>) {
        const fake = yield* ask(inner, "POST", "/api/observability/v1/traces", h);
        expect(fake.responses[0]?.head.s, JSON.stringify(h)).toBe(400);
      }
      expect(reached).toEqual([]);
    }),
  ),
);
