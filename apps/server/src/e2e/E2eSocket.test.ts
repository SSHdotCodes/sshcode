// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Real Node server and raw upgrades; the test client is plain promises.
import * as NodeHttp from "node:http";
import * as NodeZlib from "node:zlib";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it as one } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ProviderInstanceId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import {
  E2E_PHONE_ORIGIN,
  parseEnrollmentCode,
  deriveEnrollmentPsk,
} from "@t3tools/shared/e2e/enrollment";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
  type NoiseTransport,
} from "@t3tools/shared/e2e/noise";
import {
  createStreamSession,
  type ControlMessage,
  type EncryptedStreamSession,
} from "@t3tools/shared/e2e/streams";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { RpcClient, RpcSerialization, RpcServer } from "effect/rpc";

import * as OwnerSession from "../auth/OwnerSession.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as SessionInvalidation from "../auth/SessionInvalidation.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as Config from "../config.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import { nativeSessionRpcHandlers } from "../ws.ts";
import * as Devices from "./E2eDeviceStore.ts";
import * as Enrollment from "./E2eEnrollment.ts";
import {
  E2E_SOCKET_PATH,
  E2eChannelGrants,
  E2eSwitch,
  HalfOpenTables,
  innerRpcSocket,
  serveE2eSocket,
  toRpcSession,
  type ChannelGrant,
  type ChannelOpen,
  type E2eSessionContext,
  type PeerKind,
} from "./E2eSocket.ts";
import { sideBySide } from "../testUtils/sideBySide.ts";

const it = sideBySide(one);

const primitives = nodeNoisePrimitives;
const environmentId = EnvironmentId.make("e2e-socket-test");
const encoder = new TextEncoder();

// --- The RPC used end to end: an existing WsRpcGroup method ------------------

const group = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      typeof WS_METHODS.nativeSessionsDiscover
    > => tag !== WS_METHODS.nativeSessionsDiscover,
  ),
);
const nativeSession = {
  sessionKey: "opaque-selection",
  provider: "codex" as const,
  providerInstanceId: ProviderInstanceId.make("codex"),
  nativeId: "native-id",
  title: "Terminal task",
  cwd: "/fixture/workspace",
  host: "fixture-host",
  lastActiveAt: "2020-01-01T00:00:00Z",
  importedThreadId: null,
  mayBeActive: true,
};
const handlers = nativeSessionRpcHandlers({
  discoverNative: (input) =>
    Effect.succeed({
      // A long query gets a response well above 1 KiB (record-layer DEFLATE, §5.4).
      sessions: Array.from({ length: (input.query ?? "").length > 100 ? 4 : 1 }, () => ({
        ...nativeSession,
        title: `${nativeSession.title} ${input.query}`,
      })),
      nextCursor: null,
      scanning: false,
    }),
  previewNative: () => Effect.die("unused"),
  openNative: () => Effect.die("unused"),
});
const handlerLayer = group.toLayer({
  [WS_METHODS.nativeSessionsDiscover]: handlers[WS_METHODS.nativeSessionsDiscover],
});

/** The production composition minus the full handler set: same RPC server, same trick. */
const rpcOver = (scopes: E2eSessionContext["scopes"], socket: Socket.Socket) =>
  Effect.gen(function* () {
    const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
    yield* RpcServer.make(group).pipe(
      Effect.provide(Layer.mergeAll(handlerLayer, RpcAuthorization.layer(scopes))),
      Effect.provideService(RpcServer.Protocol, protocol),
      Effect.forkScoped,
    );
    const outer = yield* HttpServerRequest.HttpServerRequest;
    yield* httpEffect.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        Object.create(outer, {
          upgrade: { get: () => Effect.succeed(socket) },
          headers: { value: {} },
        }) as HttpServerRequest.HttpServerRequest,
      ),
    );
  }).pipe(Effect.provide(RpcSerialization.layerJson), Effect.scoped);

// --- Server harness -----------------------------------------------------------

interface Probe {
  rpcSessions: number;
  readonly contexts: E2eSessionContext[];
  readonly invalidated: string[];
  readonly awaitInvalidationCalls: string[];
  peer: PeerKind;
  readonly pinned: string[];
}

const environment = Layer.succeed(Environment.ServerEnvironment, {
  getEnvironmentId: Effect.succeed(environmentId),
  getDescriptor: Effect.die("Unexpected descriptor request."),
});

const deviceStoreLayer = Devices.layer.pipe(Layer.provide(Secrets.layer));

const startServer = (
  options: {
    readonly grants?: E2eChannelGrants["Service"];
    readonly store?: typeof deviceStoreLayer;
  } = {},
) =>
  Effect.gen(function* () {
    const probe: Probe = {
      rpcSessions: 0,
      contexts: [],
      invalidated: [],
      awaitInvalidationCalls: [],
      peer: "loopback",
      pinned: [],
    };
    const tables = new HalfOpenTables();
    const spySessions = Layer.mock(SessionStore.SessionStore)({
      cookieName: "fixture-cookie",
      legacyCookieName: undefined,
      awaitInvalidation: (sessionId) => {
        probe.awaitInvalidationCalls.push(sessionId);
        return Effect.void;
      },
    });
    const route = HttpRouter.add(
      "GET",
      E2E_SOCKET_PATH,
      serveE2eSocket({
        tables,
        peerKind: () => probe.peer,
        serveRpc: (context, socket) =>
          Effect.gen(function* () {
            probe.rpcSessions++;
            probe.contexts.push(context);
            // Like a handler that ends its stream when the credential goes.
            yield* Effect.raceFirst(
              rpcOver(context.scopes, socket),
              SessionInvalidation.awaitFor(toRpcSession(context)).pipe(
                Effect.andThen(Effect.sync(() => probe.invalidated.push(context.deviceId))),
                Effect.orDie,
              ),
            );
          }).pipe(Effect.scoped, Effect.provide(spySessions)),
      }),
    );
    const plain = HttpRouter.add(
      "GET",
      "/plain",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        yield* rpcOver([AuthOrchestrationReadScope], yield* request.upgrade).pipe(Effect.orDie);
        return HttpServerResponse.empty();
      }),
    );
    const core = Enrollment.layer.pipe(Layer.provideMerge(options.store ?? deviceStoreLayer));
    const services = yield* Layer.build(
      HttpRouter.serve(Layer.mergeAll(route, plain), {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(
        Layer.provideMerge(core),
        Layer.provide(
          Layer.succeed(E2eSwitch, {
            maybeRun: (deviceId) => Effect.sync(() => probe.pinned.push(deviceId)),
          }),
        ),
        Layer.provide(
          options.grants ? Layer.succeed(E2eChannelGrants, options.grants) : Layer.empty,
        ),
        Layer.provideMerge(
          NodeHttpServer.layer(() => NodeHttp.createServer(), {
            port: 0,
            host: "127.0.0.1",
            // As production: the socket must refuse to negotiate it anyway.
            websocket: { perMessageDeflate: true },
          }),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            Config.layerTest(process.cwd(), { prefix: "t3-e2e-socket-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            NodeServices.layer,
            environment,
          ),
        ),
      ),
    );
    const server = Context.get(services, HttpServer.HttpServer);
    const address = server.address;
    if (!("port" in address)) return yield* Effect.die("Expected a TCP address.");
    const store = Context.get(services, Devices.E2eDeviceStore);
    const enrollment = Context.get(services, Enrollment.E2eEnrollment);
    const serverKey = yield* store
      .withIdentity((identity) => identity.publicKey())
      .pipe(Effect.orElseSucceed(() => new Uint8Array(32)));
    return {
      port: address.port,
      url: `ws://127.0.0.1:${address.port}${E2E_SOCKET_PATH}`,
      probe,
      tables,
      store,
      enrollment,
      serverKey,
    };
  });

type Server = Effect.Success<ReturnType<typeof startServer>>;

// --- Test client (the core's handshake and stream session; E8 replaces it) ------

const newIdentity = () => {
  const raw = primitives.randomBytes(32);
  try {
    return new NoiseIdentity(primitives, raw);
  } finally {
    raw.fill(0);
  }
};

const payload3 = (extra: Record<string, unknown> = {}) => ({
  v: 1,
  vmax: 1,
  op: ORCHESTRATION_PROTOCOL_VERSION,
  client: { surface: "mobile", appVersion: "fixture" },
  ...extra,
});

const concat = (prefix: ReadonlyArray<number>, bytes: Uint8Array) => {
  const out = new Uint8Array(prefix.length + bytes.length);
  out.set(prefix);
  out.set(bytes, prefix.length);
  return out;
};

interface ClientOptions {
  readonly identity: NoiseIdentity;
  readonly pin: Uint8Array;
  readonly payload?: Record<string, unknown>;
  /** Enroll with this typed code instead of reconnecting. */
  readonly code?: string;
  readonly origin?: string;
  readonly query?: string;
  /** Send a CONTROL record right after message 3, before `ready` (a protocol error). */
  readonly sendBeforeReady?: ControlMessage;
}

interface Client {
  readonly controls: ControlMessage[];
  readonly closed: Promise<number>;
  readonly control: (t: string, ms?: number) => Promise<ControlMessage | undefined>;
  readonly session: EncryptedStreamSession | undefined;
  readonly rpc: ReturnType<typeof innerRpcSocket> | undefined;
  readonly close: () => void;
}

const sleep = (ms: number) =>
  new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ms));

const openSocket = (url: string, origin?: string) => {
  const ws = new WebSocket(
    url,
    // Node's WebSocket (undici) takes extra headers here.
    (origin ? { headers: { origin } } : undefined) as never,
  );
  ws.binaryType = "arraybuffer";
  const inbox: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  let deliver: ((bytes: Uint8Array) => void) | undefined;
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener("close", (event) => {
      resolve(event.code);
      wake?.();
    }),
  );
  const state = { closed: false };
  void closed.then(() => {
    state.closed = true;
  });
  ws.addEventListener("message", (event) => {
    const bytes = new Uint8Array(event.data as ArrayBuffer);
    if (deliver) deliver(bytes);
    else inbox.push(bytes);
    wake?.();
  });
  const opened = new Promise<boolean>((resolve) => {
    ws.addEventListener("open", () => resolve(true));
    ws.addEventListener("error", () => resolve(false));
  });
  const next = async (ms = 30_000): Promise<Uint8Array | undefined> => {
    const deadline = sleep(ms);
    while (inbox.length === 0 && !state.closed) {
      const woke = new Promise<void>((resolve) => {
        wake = resolve;
      });
      if ((await Promise.race([woke, deadline])) === "timeout") return undefined;
    }
    return inbox.shift();
  };
  return {
    ws,
    opened,
    closed,
    next,
    received: () => inbox.length,
    route: (handler: (bytes: Uint8Array) => void) => {
      deliver = handler;
      for (const bytes of inbox.splice(0)) handler(bytes);
    },
  };
};

const connect = async (url: string, options: ClientOptions): Promise<Client> => {
  const socket = openSocket(url + (options.query ?? ""), options.origin);
  const controls: ControlMessage[] = [];
  const waiters = new Set<() => void>();
  const result: { -readonly [K in keyof Client]: Client[K] } = {
    controls,
    closed: socket.closed,
    control: async (t, ms = 30_000) => {
      const deadline = sleep(ms);
      while (true) {
        const found = controls.find((message) => message.t === t);
        if (found) return found;
        const woke = new Promise<void>((resolve) => waiters.add(resolve));
        if (
          (await Promise.race([woke, deadline, socket.closed.then(() => "closed")])) !== undefined
        ) {
          return controls.find((message) => message.t === t);
        }
      }
    },
    session: undefined,
    rpc: undefined,
    close: () => socket.ws.close(),
  };
  if (!(await socket.opened)) return result;
  const enroll = options.code !== undefined;
  const pattern = enroll ? "XXpsk3" : "XX";
  const psk = enroll
    ? deriveEnrollmentPsk(primitives, parseEnrollmentCode(options.code!), environmentId)
    : undefined;
  const handshake = createNoiseHandshake(primitives, {
    role: "initiator",
    identity: options.identity,
    prologue: sshCodeNoisePrologue(pattern, environmentId),
    expectedRemoteStaticKey: options.pin,
    ...(psk ? { pattern: "XXpsk3" as const, psk } : { pattern: "XX" as const }),
  });
  try {
    const m1 = await handshake.writeMessage();
    socket.ws.send(concat([0x54, 0x33, 0x45, 0x32, 1, enroll ? 2 : 1], m1));
    const m2 = await socket.next();
    if (!m2 || m2[0] !== 2) return result;
    await handshake.readMessage(m2.subarray(1));
    const m3 = await handshake.writeMessage(
      encoder.encode(JSON.stringify(options.payload ?? payload3())),
    );
    socket.ws.send(concat([3], m3));
    const finished = await handshake.finish();
    if (finished.state !== "ready") return result;
    const transport: NoiseTransport = finished.result.transport;
    if (options.sendBeforeReady) {
      socket.ws.send(
        await transport.sendRecord({
          kind: 2,
          flags: 1,
          streamId: 0,
          data: encoder.encode(JSON.stringify(options.sendBeforeReady)),
        }),
      );
    }
    let rpc: ReturnType<typeof innerRpcSocket> | undefined;
    const session = createStreamSession({
      role: "client",
      transport,
      inflateRpc: (compressed, maxOutputBytes) =>
        new Uint8Array(NodeZlib.inflateRawSync(compressed, { maxOutputLength: maxOutputBytes })),
      clock: {
        now: () => performance.now(),
        schedule: (delay, run) => {
          const timer = setTimeout(run, delay);
          return () => clearTimeout(timer);
        },
      },
      sendCiphertext: (bytes) => socket.ws.send(bytes),
      onEvent: (event) => {
        if (event.type === "control") {
          controls.push(event.message);
          for (const wake of waiters) wake();
          waiters.clear();
        } else if (event.type === "rpc") {
          rpc?.push(event.message);
        }
      },
    });
    rpc = innerRpcSocket(session);
    result.session = session;
    result.rpc = rpc;
    socket.route((bytes) => session.receiveCiphertext(bytes));
    return result;
  } catch {
    return result;
  } finally {
    handshake.close();
    psk?.fill(0);
  }
};

const live = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.scoped(effect);

const addPhone = (server: Server, kind: Devices.Device["kind"] = "ios", codeOrigin?: string) =>
  Effect.gen(function* () {
    const identity = newIdentity();
    const device = yield* server.store.addDevice(
      identity.publicKey(),
      { label: "Fixture device", kind, enrolledVia: "key", ...(codeOrigin ? { codeOrigin } : {}) },
      { hasLiveGrant: () => false },
    );
    return { identity, device };
  });

/** One RPC client per socket: its scope ends the socket. */
const callDiscover = (socket: Socket.Socket, queries: ReadonlyArray<string> = ["terminal"]) =>
  Effect.gen(function* () {
    const client = yield* RpcClient.make(group);
    return yield* Effect.forEach(queries, (query) =>
      client[WS_METHODS.nativeSessionsDiscover]({ query }),
    );
  }).pipe(
    Effect.provide(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(Layer.succeed(Socket.Socket, socket)),
        Layer.provide(RpcSerialization.layerJson),
      ),
    ),
    Effect.scoped,
  );

// --- Tests --------------------------------------------------------------------

it.live(
  "enrolls with a typed code, reconnects, and answers an existing RPC exactly as the plain socket does",
  () =>
    live(
      Effect.gen(function* () {
        const server = yield* startServer();
        const reply = yield* server.enrollment
          .start({ mode: "typed" })
          .pipe(Effect.provideService(OwnerSession.OwnerSession, { source: "control" }));
        if (reply.mode !== "typed") return yield* Effect.die("Expected typed enrollment.");
        const identity = newIdentity();
        const enrolled = yield* Effect.promise(() =>
          connect(server.url, {
            identity,
            pin: server.serverKey,
            code: reply.typedCode,
            payload: payload3({ enroll: { label: "Fixture phone", kind: "ios" } }),
          }),
        );
        const ready = yield* Effect.promise(() => enrolled.control("ready"));
        // Enrollment itself runs version 1; `vmax` is the newest this server runs, so the
        // device's later reconnects can use it.
        expect(ready).toMatchObject({ t: "ready", v: 1, vmax: 2, require: false, mixed: false });
        const deviceId = String(ready?.deviceId);
        enrolled.close();

        const again = yield* Effect.promise(() =>
          connect(server.url, { identity, pin: server.serverKey }),
        );
        expect((yield* Effect.promise(() => again.control("ready")))?.deviceId).toBe(deviceId);
        const long = "x".repeat(450);
        const [viaE2e, bigViaE2e] = yield* callDiscover(again.rpc!.socket, ["terminal", long]);
        const [viaPlain] = yield* callDiscover(
          yield* Socket.makeWebSocket(`ws://127.0.0.1:${server.port}/plain`).pipe(
            Effect.provide(Socket.layerWebSocketConstructorGlobal),
          ),
        );
        expect(viaE2e).toEqual(viaPlain);
        expect(viaE2e?.sessions[0]?.title).toBe("Terminal task terminal");
        // A response above 1 KiB travels as a record-layer DEFLATE message (§5.4).
        expect(bigViaE2e?.sessions).toHaveLength(4);
        expect(bigViaE2e?.sessions[3]?.title).toBe(`Terminal task ${long}`);
        // The context: standard scopes, the device subject, nothing from the URL.
        const context = server.probe.contexts.at(-1)!;
        expect(context.subject).toBe(`e2e-device:${deviceId}`);
        expect(context.client).toEqual({ surface: "mobile", appVersion: "fixture" });
        expect(server.probe.awaitInvalidationCalls).toEqual([]);
        again.close();
      }),
    ),
  30_000,
);

it.live(
  "refuses an unknown key with device-unknown and no version text, whatever the payload",
  () =>
    live(
      Effect.gen(function* () {
        const server = yield* startServer();
        for (const payload of [payload3(), payload3({ op: 0 }), { v: 9 }]) {
          const client = yield* Effect.promise(() =>
            connect(server.url, {
              identity: newIdentity(),
              pin: server.serverKey,
              payload,
              // Credentials on the URL are ignored: nothing reads the query.
              query: "?wsTicket=fixture-ticket&token=fixture-token",
            }),
          );
          const close = yield* Effect.promise(() => client.control("close"));
          expect(close).toEqual({
            t: "close",
            reason: "device-unknown",
            message: "This Mac doesn't know this device.",
          });
          expect(yield* Effect.promise(() => client.closed)).toBe(1000);
          expect(client.controls.map((message) => message.t)).toEqual(["close"]);
        }
        expect(server.probe.rpcSessions).toBe(0);
      }),
    ),
);

it.live("checks the version only for a known device", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      const { identity } = yield* addPhone(server);
      const client = yield* Effect.promise(() =>
        connect(server.url, { identity, pin: server.serverKey, payload: payload3({ op: 0 }) }),
      );
      expect((yield* Effect.promise(() => client.control("close")))?.reason).toBe(
        "protocol-incompatible",
      );
      expect(server.probe.rpcSessions).toBe(0);
    }),
  ),
);

it.live("closes a client that sends a record before ready (pinned before ready), with no RPC", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      const { identity, device } = yield* addPhone(server);
      const client = yield* Effect.promise(() =>
        connect(server.url, {
          identity,
          pin: server.serverKey,
          sendBeforeReady: { t: "pinned", deviceId: device.id },
        }),
      );
      // Dropped at once: no close handshake with a peer that broke the protocol.
      expect(yield* Effect.promise(() => client.closed)).toBe(1006);
      expect(client.controls).toEqual([]);
      expect(server.probe.rpcSessions).toBe(0);
      expect(server.probe.pinned).toEqual([]);
    }),
  ),
);

it.live("runs the switch hook once on pinned after ready, and ignores repeats", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      const { identity, device } = yield* addPhone(server);
      const client = yield* Effect.promise(() =>
        connect(server.url, { identity, pin: server.serverKey }),
      );
      yield* Effect.promise(() => client.control("ready"));
      yield* Effect.promise(async () => {
        await client.session!.sendControl({ t: "pinned", deviceId: device.id });
        await client.session!.sendControl({ t: "pinned", deviceId: device.id });
        await sleep(200);
      });
      expect(server.probe.pinned).toEqual([device.id]);
      client.close();
    }),
  ),
);

it.live(
  "AUTHORIZE branches on payload3.channel: devices and grants never stand in for each other",
  () =>
    live(
      Effect.gen(function* () {
        const grantKey = newIdentity();
        const grantedFor: { deviceId?: string } = {};
        let taken = 0;
        const grants: E2eChannelGrants["Service"] = {
          has: (key) => primitives.equal(key, grantKey.publicKey()),
          open: (key) =>
            Effect.sync((): ChannelOpen => {
              if (
                !primitives.equal(key, grantKey.publicKey()) ||
                grantedFor.deviceId === undefined
              ) {
                return { kind: "refused", reason: "device-unknown" };
              }
              taken++;
              const grant: ChannelGrant = {
                deviceId: grantedFor.deviceId,
                scopes: [AuthOrchestrationReadScope],
                channelTarget: "preview",
                revoked: Effect.never,
                allows: () => Effect.succeed(false),
              };
              return { kind: "open", grant };
            }),
          request: () => Effect.die("unused"),
          sessionClosed: () => Effect.void,
        };
        const server = yield* startServer({ grants });
        const { identity, device } = yield* addPhone(server);
        grantedFor.deviceId = device.id;
        // An enrolled device key on a channel handshake: no session.
        const asChannel = yield* Effect.promise(() =>
          connect(server.url, {
            identity,
            pin: server.serverKey,
            payload: payload3({ channel: true }),
          }),
        );
        expect((yield* Effect.promise(() => asChannel.control("close")))?.reason).toBe(
          "device-unknown",
        );
        // A grant key without `channel`: not a device.
        const asMain = yield* Effect.promise(() =>
          connect(server.url, { identity: grantKey, pin: server.serverKey }),
        );
        expect((yield* Effect.promise(() => asMain.control("close")))?.reason).toBe(
          "device-unknown",
        );
        expect(taken).toBe(0);
        // The grant key on a channel handshake: a channel context, no RPC server.
        const channel = yield* Effect.promise(() =>
          connect(server.url, {
            identity: grantKey,
            pin: server.serverKey,
            payload: payload3({ channel: true }),
          }),
        );
        expect((yield* Effect.promise(() => channel.control("ready")))?.deviceId).toBe(device.id);
        expect(taken).toBe(1);
        expect(server.probe.rpcSessions).toBe(0);
        channel.close();
      }),
    ),
);

it.live(
  "with no grants service, a channel handshake is refused and CONTROL channel is refused",
  () =>
    live(
      Effect.gen(function* () {
        const server = yield* startServer();
        const { identity } = yield* addPhone(server);
        const main = yield* Effect.promise(() =>
          connect(server.url, { identity, pin: server.serverKey }),
        );
        yield* Effect.promise(() => main.control("ready"));
        yield* Effect.promise(() =>
          main.session!.sendControl({
            t: "channel",
            key: "fixture-key",
            target: { kind: "preview" },
          }),
        );
        expect(yield* Effect.promise(() => main.control("channel-refused"))).toEqual({
          t: "channel-refused",
          key: "fixture-key",
          reason: "target",
        });
        const channel = yield* Effect.promise(() =>
          connect(server.url, {
            identity: newIdentity(),
            pin: server.serverKey,
            payload: payload3({ channel: true }),
          }),
        );
        expect((yield* Effect.promise(() => channel.control("close")))?.reason).toBe(
          "device-unknown",
        );
        main.close();
      }),
    ),
);

it.live("a locked store refuses every mode before message 2", () =>
  live(
    Effect.gen(function* () {
      const locked = Layer.mock(Devices.E2eDeviceStore)({
        state: Effect.succeed({
          status: "locked",
          require: true,
          requireWasOn: false,
          notice: "locked",
        } as const),
        requireState: Effect.succeed("locked" as const),
        withIdentity: () => Effect.fail(new Devices.DeviceStoreError({ reason: "locked" })),
        changes: Effect.never as never,
      });
      const server = yield* startServer({ store: locked });
      for (const options of [
        { payload: payload3() },
        { payload: payload3({ channel: true }) },
        {
          code: "7KQ2-M9XD-4TVB-HP3R-D",
          payload: payload3({ enroll: { label: "x", kind: "ios" } }),
        },
      ]) {
        const socket = openSocket(server.url);
        yield* Effect.promise(() => socket.opened);
        const identity = newIdentity();
        const enroll = "code" in options;
        const handshake = createNoiseHandshake(primitives, {
          role: "initiator",
          identity,
          prologue: sshCodeNoisePrologue(enroll ? "XXpsk3" : "XX", environmentId),
          ...(enroll
            ? { pattern: "XXpsk3" as const, psk: new Uint8Array(32).fill(7) }
            : { pattern: "XX" as const }),
        });
        const m1 = yield* Effect.promise(() => handshake.writeMessage());
        socket.ws.send(concat([0x54, 0x33, 0x45, 0x32, 1, enroll ? 2 : 1], m1));
        expect(yield* Effect.promise(() => socket.next(2_000))).toBeUndefined();
        yield* Effect.promise(() => socket.closed);
        handshake.close();
      }
    }),
  ),
);

it.live(
  "removing a device closes its live session with device-removed and fires invalidation",
  () =>
    live(
      Effect.gen(function* () {
        const server = yield* startServer();
        const { identity, device } = yield* addPhone(server);
        const client = yield* Effect.promise(() =>
          connect(server.url, { identity, pin: server.serverKey }),
        );
        yield* Effect.promise(() => client.control("ready"));
        yield* Effect.promise(() => sleep(100));
        expect(yield* server.store.removeDevice(device.id)).toBe(true);
        expect((yield* Effect.promise(() => client.control("close")))?.reason).toBe(
          "device-removed",
        );
        expect(yield* Effect.promise(() => client.closed)).toBe(1000);
        expect(server.probe.invalidated).toEqual([device.id]);
        // The E2E path never asks SessionStore (it would return at once for an unknown id).
        expect(server.probe.awaitInvalidationCalls).toEqual([]);
      }),
    ),
);

it.live("removing an allowed web origin closes that origin's live session within 1 s", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      const origin = "https://web.example.invalid";
      yield* server.store.updatePolicy(() => ({ allowedWebOrigins: [origin] }));
      const { identity } = yield* addPhone(server, "web", origin);
      const client = yield* Effect.promise(() =>
        connect(server.url, {
          identity,
          pin: server.serverKey,
          origin,
          payload: payload3({
            client: { surface: "web", appVersion: "fixture", codeOrigin: origin },
          }),
        }),
      );
      expect((yield* Effect.promise(() => client.control("ready")))?.t).toBe("ready");
      yield* server.store.updatePolicy(() => ({ allowedWebOrigins: [] }));
      const close = yield* Effect.promise(() => client.control("close", 1_000));
      expect(close?.reason).toBe("web-origin-not-allowed");
      // And a reconnect from that origin is now refused.
      const again = yield* Effect.promise(() =>
        connect(server.url, {
          identity,
          pin: server.serverKey,
          origin,
          payload: payload3({
            client: { surface: "web", appVersion: "fixture", codeOrigin: origin },
          }),
        }),
      );
      expect((yield* Effect.promise(() => again.control("close")))?.reason).toBe(
        "web-origin-not-allowed",
      );
    }),
  ),
);

it.live.each(["checked", "opened"] as const)(
  "a web origin removed while its session is being %s does not leave it open",
  (step) =>
    live(
      Effect.gen(function* () {
        const origin = "https://web.example.invalid";
        let armed = false;
        // The store runs `remove` where the socket has just looked, or is about to say `ready`.
        const store = Layer.effect(
          Devices.E2eDeviceStore,
          Effect.map(Devices.E2eDeviceStore, (base) => {
            const remove = Effect.suspend(() => {
              if (!armed) return Effect.void;
              armed = false;
              return Effect.orDie(base.updatePolicy(() => ({ allowedWebOrigins: [] })));
            });
            return Devices.E2eDeviceStore.of({
              ...base,
              ...(step === "checked"
                ? { findDevice: (key) => Effect.tap(base.findDevice(key), () => remove) }
                : { requireState: Effect.tap(base.requireState, () => remove) }),
            });
          }),
        ).pipe(Layer.provide(deviceStoreLayer));
        const server = yield* startServer({ store });
        yield* server.store.updatePolicy(() => ({ allowedWebOrigins: [origin] }));
        const { identity } = yield* addPhone(server, "web", origin);
        armed = true;
        const client = yield* Effect.promise(() =>
          connect(server.url, {
            identity,
            pin: server.serverKey,
            origin,
            payload: payload3({
              client: { surface: "web", appVersion: "fixture", codeOrigin: origin },
            }),
          }),
        );
        expect((yield* Effect.promise(() => client.control("close", 2_000)))?.reason).toBe(
          "web-origin-not-allowed",
        );
      }),
    ),
);

it.live(
  "a web origin removed while opening is refused before ready even amid a burst of other notices",
  () =>
    live(
      Effect.gen(function* () {
        const origin = "https://web.example.invalid";
        let armed = false;
        const store = Layer.effect(
          Devices.E2eDeviceStore,
          Effect.map(Devices.E2eDeviceStore, (base) =>
            Devices.E2eDeviceStore.of({
              ...base,
              requireState: Effect.tap(base.requireState, () =>
                Effect.gen(function* () {
                  if (!armed) return;
                  armed = false;
                  yield* Effect.orDie(base.updatePolicy(() => ({ allowedWebOrigins: [] })));
                  // More notices than the forwarding queue holds must never evict origin removal.
                  for (let i = 0; i < 140; i += 1) {
                    yield* base.outsideAgentsEnabled;
                  }
                }),
              ),
            }),
          ),
        ).pipe(Layer.provide(deviceStoreLayer));
        const server = yield* startServer({ store });
        yield* server.store.updatePolicy(() => ({ allowedWebOrigins: [origin] }));
        const { identity } = yield* addPhone(server, "web", origin);
        armed = true;
        const client = yield* Effect.promise(() =>
          connect(server.url, {
            identity,
            pin: server.serverKey,
            origin,
            payload: payload3({
              client: { surface: "web", appVersion: "fixture", codeOrigin: origin },
            }),
          }),
        );
        expect((yield* Effect.promise(() => client.control("close", 2_000)))?.reason).toBe(
          "web-origin-not-allowed",
        );
        expect(yield* Effect.promise(() => client.control("ready", 50))).toBeUndefined();
      }),
    ),
);

it.live("an Origin header that is not the device's code origin is refused", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      const { identity } = yield* addPhone(server);
      const client = yield* Effect.promise(() =>
        connect(server.url, {
          identity,
          pin: server.serverKey,
          origin: "https://other.example.invalid",
        }),
      );
      expect((yield* Effect.promise(() => client.control("close")))?.reason).toBe(
        "web-origin-not-allowed",
      );
    }),
  ),
);

it.live("devices-changed reaches two open sessions on enroll-key", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      const first = yield* addPhone(server);
      const second = yield* addPhone(server, "desktop");
      const clients = yield* Effect.promise(() =>
        Promise.all(
          [first, second].map((device) =>
            connect(server.url, { identity: device.identity, pin: server.serverKey }),
          ),
        ),
      );
      for (const client of clients) yield* Effect.promise(() => client.control("ready"));
      const added = newIdentity();
      yield* server.enrollment
        .enrollKey({
          publicKey: Buffer.from(added.publicKey()).toString("base64url"),
          label: "Fixture server",
        })
        .pipe(Effect.provideService(OwnerSession.OwnerSession, { source: "control" }));
      for (const client of clients) {
        const change = yield* Effect.promise(() => client.control("devices-changed"));
        expect(change).toMatchObject({
          t: "devices-changed",
          change: "added",
          label: "Fixture server",
        });
        expect(Object.keys(change ?? {}).toSorted()).toEqual(["at", "change", "label", "t"]);
        client.close();
      }
    }),
  ),
);

/** The test clock: real, except that waits of 3 s or more never end. */
const holdingLongSleeps = (clock: Clock.Clock): Clock.Clock => ({
  currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
  currentTimeMillis: clock.currentTimeMillis,
  currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
  currentTimeNanos: clock.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: clock.monotonicTimeNanos,
  sleep: (duration) =>
    Duration.toMillis(duration) >= 3_000 ? Effect.never : clock.sleep(duration),
});

it.live(
  "200 half-open loopback sockets evict oldest-first and leave fresh loopback and remote sockets working",
  () =>
    live(
      Effect.gen(function* () {
        // The 3 s first-message window never ends here, so only eviction closes a socket and
        // the counts cannot race it (review-1 L3).
        const clock = yield* Clock.Clock;
        const server = yield* startServer().pipe(
          Effect.provideService(Clock.Clock, holdingLongSleeps(clock)),
        );
        const { identity } = yield* addPhone(server);
        // Ten at a time: Node gives up on a connection after 10 s, which 200 at once can need on a
        // busy computer, and one that gave up is one eviction less.
        const idle: Array<ReturnType<typeof openSocket>> = [];
        while (idle.length < 200) {
          const more = Array.from({ length: 10 }, () => openSocket(server.url));
          idle.push(...more);
          const opened = yield* Effect.promise(() => Promise.all(more.map((one) => one.opened)));
          expect(opened).not.toContain(false);
        }
        const closed = idle.map(() => false);
        // The milestone: the 136th eviction has reached its client.
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              let count = 0;
              idle.forEach((socket, index) =>
                socket.closed.then(() => {
                  closed[index] = true;
                  if (++count === 136) resolve();
                }),
              );
            }),
        );
        const oldest = idle.slice(0, 136);
        yield* Effect.promise(() => Promise.all(oldest.map((socket) => socket.closed)));
        expect(server.tables.size("loopback")).toBe(64);
        // 136 were closed to make room, oldest admitted first; 64 are still open.
        expect(closed.filter(Boolean)).toHaveLength(136);
        expect(closed.slice(0, 130)).not.toContain(false);
        const loopback = yield* Effect.promise(() =>
          connect(server.url, { identity, pin: server.serverKey }),
        );
        expect((yield* Effect.promise(() => loopback.control("ready")))?.t).toBe("ready");
        server.probe.peer = "remote";
        const remote = yield* Effect.promise(() =>
          connect(server.url, { identity, pin: server.serverKey }),
        );
        expect((yield* Effect.promise(() => remote.control("ready")))?.t).toBe("ready");
        expect(server.tables.size("remote")).toBe(0);
        for (const socket of idle) socket.ws.close();
        loopback.close();
        remote.close();
      }),
    ),
  120_000,
);

it.live("closes a socket that sends no message 1 within 10 s", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      const socket = openSocket(server.url);
      yield* Effect.promise(() => socket.opened);
      const started = performance.now();
      yield* Effect.promise(() => socket.closed);
      const elapsed = performance.now() - started;
      expect(elapsed).toBeGreaterThan(9_000);
      expect(elapsed).toBeLessThan(20_000);
      expect(server.tables.size("loopback")).toBe(0);
    }),
  ),
);

it.live("drops a socket that sends more than message 1 allows, and text frames", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      // A header announcing 60,000 bytes is refused from the header alone: the
      // socket goes long before message 1's 10 s timer, without the payload.
      const socket = yield* Effect.promise(() => rawUpgrade(server.port));
      const started = performance.now();
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      socket.write(
        Buffer.concat([Buffer.from([0x82, 0x80 | 126, 0xea, 0x60, 1, 2, 3, 4]), Buffer.alloc(100)]),
      );
      yield* Effect.promise(() => closed);
      expect(performance.now() - started).toBeLessThan(1_000);
      const text = openSocket(server.url);
      yield* Effect.promise(() => text.opened);
      text.ws.send("T3E2");
      expect(yield* Effect.promise(() => text.closed)).toBe(1002);
    }),
  ),
);

/** A raw upgraded TCP socket to the e2e path (no WebSocket client in between). */
const rawUpgrade = (port: number) =>
  new Promise<import("node:net").Socket>((resolve, reject) => {
    const request = NodeHttp.request({
      host: "127.0.0.1",
      port,
      path: E2E_SOCKET_PATH,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": Buffer.from("0123456789abcdef").toString("base64"),
      },
    });
    request.on("upgrade", (_response, socket) => {
      socket.on("error", () => undefined);
      // The upgraded socket stays paused until read; read it, or the server's FIN
      // is never seen and "close" never fires.
      socket.resume();
      resolve(socket);
    });
    request.on("error", reject);
    request.end();
  });

it.live("a protocol error after the server closed raises nothing uncaught", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      const socket = yield* Effect.promise(() => rawUpgrade(server.port));
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      // A bad message 1 (masked, binary, wrong magic) makes the server close; then an
      // unmasked frame, which `ws` would reject after Effect has let go of the socket.
      socket.write(Buffer.from([0x82, 0x86, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6]));
      yield* Effect.promise(() => sleep(50));
      socket.write(Buffer.from([0x82, 0x00]));
      // Vitest fails the run on an uncaught exception from `ws`.
      yield* Effect.promise(() => closed);
    }),
  ),
);

one.live("late `ws` errors stay harmless without any handle on its WebSocket", () =>
  live(
    Effect.gen(function* () {
      // Hide `ws`'s WebSocket from symbol lookups, as a `ws` without its
      // internal `websocket` key would (`ws` itself reads its own key directly).
      const symbols = Object.getOwnPropertySymbols;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          Object.getOwnPropertySymbols = (target) =>
            symbols(target).filter((symbol) => symbol.description !== "websocket");
        }),
        () =>
          Effect.sync(() => {
            Object.getOwnPropertySymbols = symbols;
          }),
      );
      const uncaught: unknown[] = [];
      const onUncaught = (error: unknown) => uncaught.push(error);
      yield* Effect.acquireRelease(
        Effect.sync(() => process.on("uncaughtException", onUncaught)),
        () => Effect.sync(() => process.off("uncaughtException", onUncaught)),
      );
      const server = yield* startServer();
      // Masked frames with an all-zero key, so payloads go out as written.
      const badMessage1 = Buffer.from([0x82, 0x86, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6]);
      const unmasked = Buffer.from([0x82, 0x00]);
      // Errors only `ws` sees: text that is not UTF-8, and a close code no peer may send.
      const badText = Buffer.from([0x81, 0x81, 0, 0, 0, 0, 0xff]);
      const badCloseCode = Buffer.from([0x88, 0x82, 0, 0, 0, 0, 0x03, 0xed]);
      const sequences: ReadonlyArray<ReadonlyArray<Buffer>> = [
        [badMessage1, unmasked],
        [badMessage1, badText],
        [badMessage1, badCloseCode],
        // In the same chunk as the message that makes the server close.
        [Buffer.concat([badMessage1, badText])],
        [Buffer.concat([badMessage1, badCloseCode])],
      ];
      for (const writes of sequences) {
        const socket = yield* Effect.promise(() => rawUpgrade(server.port));
        const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
        for (const [index, bytes] of writes.entries()) {
          if (index > 0) yield* Effect.promise(() => sleep(50));
          socket.write(bytes);
        }
        expect(yield* Effect.promise(() => Promise.race([closed, sleep(3_000)]))).not.toBe(
          "timeout",
        );
      }
      expect(uncaught).toEqual([]);
      // Still serving.
      const after = yield* Effect.promise(() => rawUpgrade(server.port));
      after.destroy();
    }),
  ),
);

it.live("upgrades without negotiating WebSocket compression", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      const headers = yield* Effect.promise(
        () =>
          new Promise<NodeHttp.IncomingHttpHeaders>((resolve, reject) => {
            const request = NodeHttp.request({
              host: "127.0.0.1",
              port: server.port,
              path: E2E_SOCKET_PATH,
              headers: {
                connection: "Upgrade",
                upgrade: "websocket",
                "sec-websocket-version": "13",
                "sec-websocket-key": Buffer.from("0123456789abcdef").toString("base64"),
                "sec-websocket-extensions": "permessage-deflate; client_max_window_bits",
              },
            });
            request.on("upgrade", (response, socket) => {
              socket.destroy();
              resolve(response.headers);
            });
            request.on("error", reject);
            request.end();
          }),
      );
      expect(headers.upgrade?.toLowerCase()).toBe("websocket");
      expect(headers["sec-websocket-extensions"]).toBeUndefined();
    }),
  ),
);

it("half-open tables evict the oldest socket awaiting message 1 before any awaiting message 3", () => {
  const tables = new HalfOpenTables(3);
  const evicted: string[] = [];
  const a = tables.admit("remote", () => evicted.push("a"));
  tables.admit("remote", () => evicted.push("b"));
  tables.admit("remote", () => evicted.push("c"));
  a.awaitingM3();
  tables.admit("remote", () => evicted.push("d"));
  expect(evicted).toEqual(["b"]);
  expect(tables.size("remote")).toBe(3);
  // The other table is independent.
  tables.admit("loopback", () => evicted.push("e"));
  expect(tables.size("loopback")).toBe(1);
  expect(evicted).toEqual(["b"]);
});

// --- Phone Origin (A-E10a ruling 2) --------------------------------------------------------------

const WEB_ORIGIN = "https://web.example.invalid";

/** The `ready` deviceId, or the close reason when refused. */
const outcome = (client: Client) =>
  Promise.race([
    client.control("ready").then((ready) => (ready ? "ready" : undefined)),
    client.control("close").then((close) => (close ? String(close.reason) : undefined)),
  ]);

it.live("phones: Origin absent or exactly the phone constant opens a main session", () =>
  live(
    Effect.gen(function* () {
      // Bug covered: React Native on Android always sends an Origin; phones send the constant.
      const server = yield* startServer();
      for (const kind of ["ios", "android"] as const) {
        for (const origin of [undefined, E2E_PHONE_ORIGIN]) {
          const { identity } = yield* addPhone(server, kind);
          const client = yield* Effect.promise(() =>
            connect(server.url, {
              identity,
              pin: server.serverKey,
              ...(origin ? { origin } : {}),
            }),
          );
          expect([kind, origin, yield* Effect.promise(() => outcome(client))]).toEqual([
            kind,
            origin,
            "ready",
          ]);
          client.close();
        }
      }
    }),
  ),
);

it.live("phones: any other Origin is refused, even an allowed web origin the phone claims", () =>
  live(
    Effect.gen(function* () {
      // Attack covered: a browser page (whose Origin is a web origin) presenting a phone's key.
      const server = yield* startServer();
      yield* server.store.updatePolicy(() => ({ allowedWebOrigins: [WEB_ORIGIN] }));
      for (const kind of ["ios", "android"] as const) {
        for (const origin of [
          WEB_ORIGIN,
          "https://other.example.invalid",
          "null",
          "t3code://app",
        ]) {
          const { identity } = yield* addPhone(server, kind);
          const client = yield* Effect.promise(() =>
            connect(server.url, {
              identity,
              pin: server.serverKey,
              origin,
              payload: payload3({
                client: { surface: "mobile", appVersion: "fixture", codeOrigin: origin },
              }),
            }),
          );
          expect([kind, origin, yield* Effect.promise(() => outcome(client))]).toEqual([
            kind,
            origin,
            "web-origin-not-allowed",
          ]);
        }
      }
    }),
  ),
);

it.live("web and desktop devices presenting the phone constant are refused", () =>
  live(
    Effect.gen(function* () {
      // Attack covered: the constant used as a way around the web origin allowlist, even when
      // an operator listed it as a web origin.
      const server = yield* startServer();
      yield* server.store.updatePolicy(() => ({
        allowedWebOrigins: [WEB_ORIGIN, E2E_PHONE_ORIGIN],
      }));
      const web = yield* addPhone(server, "web", E2E_PHONE_ORIGIN);
      const desktop = yield* addPhone(server, "desktop");
      for (const [device, surface] of [
        [web, "web"],
        [desktop, "desktop"],
      ] as const) {
        const client = yield* Effect.promise(() =>
          connect(server.url, {
            identity: device.identity,
            pin: server.serverKey,
            origin: E2E_PHONE_ORIGIN,
            payload: payload3({
              client: { surface, appVersion: "fixture", codeOrigin: E2E_PHONE_ORIGIN },
            }),
          }),
        );
        expect([surface, yield* Effect.promise(() => outcome(client))]).toEqual([
          surface,
          "web-origin-not-allowed",
        ]);
      }
      // The web rule itself is unchanged: its own allowed origin still opens.
      const allowed = yield* addPhone(server, "web", WEB_ORIGIN);
      const client = yield* Effect.promise(() =>
        connect(server.url, {
          identity: allowed.identity,
          pin: server.serverKey,
          origin: WEB_ORIGIN,
          payload: payload3({
            client: { surface: "web", appVersion: "fixture", codeOrigin: WEB_ORIGIN },
          }),
        }),
      );
      expect(yield* Effect.promise(() => outcome(client))).toBe("ready");
      // The server would wait 20 s for it to end.
      client.close();
    }),
  ),
);

const enrollWith = (
  server: Server,
  kind: "ios" | "android" | "web" | "desktop",
  origin: string | undefined,
  codeOrigin?: string,
) =>
  Effect.gen(function* () {
    const reply = yield* server.enrollment
      .start({ mode: "typed" })
      .pipe(Effect.provideService(OwnerSession.OwnerSession, { source: "control" }));
    if (reply.mode !== "typed") return yield* Effect.die("Expected typed enrollment.");
    const client = yield* Effect.promise(() =>
      connect(server.url, {
        identity: newIdentity(),
        pin: server.serverKey,
        code: reply.typedCode,
        ...(origin ? { origin } : {}),
        payload: payload3({
          client: {
            surface: kind === "ios" || kind === "android" ? "mobile" : kind,
            appVersion: "fixture",
            ...(codeOrigin ? { codeOrigin } : {}),
          },
          enroll: { label: "Fixture", kind },
        }),
      }),
    );
    const result = yield* Effect.promise(() => outcome(client));
    client.close();
    yield* server.enrollment.cancel(reply.id).pipe(Effect.ignore);
    return result;
  });

it.live("enroll mode: phones enroll with no Origin or the phone constant, nothing else", () =>
  live(
    Effect.gen(function* () {
      // Attack covered: a browser page enrolling as a phone; the constant must be the only way.
      const server = yield* startServer();
      yield* server.store.updatePolicy(() => ({ allowedWebOrigins: [WEB_ORIGIN] }));
      const results: Array<[string, string | undefined, string | undefined]> = [];
      for (const kind of ["ios", "android"] as const) {
        for (const origin of [undefined, E2E_PHONE_ORIGIN, WEB_ORIGIN]) {
          results.push([
            kind,
            origin,
            yield* enrollWith(server, kind, origin, origin === WEB_ORIGIN ? WEB_ORIGIN : undefined),
          ]);
        }
      }
      expect(results).toEqual([
        ["ios", undefined, "ready"],
        ["ios", E2E_PHONE_ORIGIN, "ready"],
        ["ios", WEB_ORIGIN, "web-origin-not-allowed"],
        ["android", undefined, "ready"],
        ["android", E2E_PHONE_ORIGIN, "ready"],
        ["android", WEB_ORIGIN, "web-origin-not-allowed"],
      ]);
    }),
  ),
);

it.live("enroll mode: web and desktop enrollments presenting the phone constant are refused", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      yield* server.store.updatePolicy(() => ({
        allowedWebOrigins: [WEB_ORIGIN, E2E_PHONE_ORIGIN],
      }));
      expect(yield* enrollWith(server, "web", E2E_PHONE_ORIGIN, E2E_PHONE_ORIGIN)).toBe(
        "web-origin-not-allowed",
      );
      expect(yield* enrollWith(server, "desktop", E2E_PHONE_ORIGIN)).toBe("web-origin-not-allowed");
      // Unchanged: a web enrollment from its allowed origin still works.
      expect(yield* enrollWith(server, "web", WEB_ORIGIN, WEB_ORIGIN)).toBe("ready");
    }),
  ),
);
