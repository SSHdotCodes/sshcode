// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Real Node server, a raw TCP proxy; the test client is plain promises.
// Channel sockets end to end (amendments A-E15a): the real E2E socket, the real
// device store and the real grant service; the core's handshake and stream
// session stand in for the client (E8/E15c replace them).
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
} from "@t3tools/shared/e2e/noise";
import {
  createStreamSession,
  type ControlMessage,
  type EncryptedStreamSession,
  type RequestHead,
  type ResponseHead,
} from "@t3tools/shared/e2e/streams";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { HttpRouter, HttpServer } from "effect/http";

import "../preview/ServerBrowserStream.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Config from "../config.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import * as Channels from "./E2eChannels.ts";
import * as Devices from "./E2eDeviceStore.ts";
import * as Enrollment from "./E2eEnrollment.ts";
import { E2E_SOCKET_PATH, HalfOpenTables, serveE2eSocket } from "./E2eSocket.ts";

const primitives = nodeNoisePrimitives;
const environmentId = EnvironmentId.make("e2e-channels-test");
const encoder = new TextEncoder();

const environment = Layer.succeed(Environment.ServerEnvironment, {
  getEnvironmentId: Effect.succeed(environmentId),
  getDescriptor: Effect.die("Unexpected descriptor request."),
});

const startServer = (options: { readonly channelPingMs?: number } = {}) =>
  Effect.gen(function* () {
    const route = HttpRouter.add(
      "GET",
      E2E_SOCKET_PATH,
      serveE2eSocket({
        tables: new HalfOpenTables(),
        // Main sessions stay open until the client goes; no RPC is used here.
        serveRpc: () => Effect.never,
        ...(options.channelPingMs ? { channelPingMs: options.channelPingMs } : {}),
      }),
    );
    const core = Enrollment.layer.pipe(
      Layer.provideMerge(Devices.layer.pipe(Layer.provide(Secrets.layer))),
    );
    const services = yield* Layer.build(
      HttpRouter.serve(route, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provide(Channels.layer),
        Layer.provideMerge(core),
        Layer.provideMerge(
          NodeHttpServer.layer(() => NodeHttp.createServer(), { port: 0, host: "127.0.0.1" }),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            Config.layerTest(process.cwd(), { prefix: "t3-e2e-channels-" }).pipe(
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
    const serverKey = yield* store
      .withIdentity((identity) => identity.publicKey())
      .pipe(Effect.orElseSucceed(() => new Uint8Array(32)));
    return { port: address.port, store, serverKey };
  });

type Server = Effect.Success<ReturnType<typeof startServer>>;

const newIdentity = () => {
  const raw = primitives.randomBytes(32);
  try {
    return new NoiseIdentity(primitives, raw);
  } finally {
    raw.fill(0);
  }
};

const sleep = (ms: number) =>
  new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ms));

interface Client {
  readonly controls: ControlMessage[];
  readonly responses: ResponseHead[];
  readonly closed: Promise<number>;
  readonly isClosed: () => boolean;
  readonly control: (t: string, ms?: number) => Promise<ControlMessage | undefined>;
  readonly session: EncryptedStreamSession | undefined;
  /**
   * Sends one CONTROL record through the Noise transport, past the stream
   * session's own checks. Only while the session has sent nothing (pings unanswered).
   */
  readonly sendRawControl: (message: ControlMessage) => Promise<void>;
  readonly close: () => void;
}

const connect = async (
  port: number,
  options: {
    readonly identity: NoiseIdentity;
    readonly pin: Uint8Array;
    readonly channel?: boolean;
    readonly answerPings?: boolean;
  },
): Promise<Client> => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${E2E_SOCKET_PATH}`);
  ws.binaryType = "arraybuffer";
  const inbox: Uint8Array[] = [];
  let deliver: ((bytes: Uint8Array) => void) | undefined;
  const waiters = new Set<() => void>();
  const wakeAll = () => {
    for (const wake of waiters) wake();
    waiters.clear();
  };
  let closedFlag = false;
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener("close", (event) => {
      closedFlag = true;
      resolve(event.code);
      wakeAll();
    }),
  );
  ws.addEventListener("message", (event) => {
    const bytes = new Uint8Array(event.data as ArrayBuffer);
    if (deliver) deliver(bytes);
    else inbox.push(bytes);
    wakeAll();
  });
  const controls: ControlMessage[] = [];
  const responses: ResponseHead[] = [];
  const result: { -readonly [K in keyof Client]: Client[K] } = {
    controls,
    responses,
    closed,
    isClosed: () => closedFlag,
    control: async (t, ms = 5_000) => {
      const deadline = sleep(ms);
      while (true) {
        const found = controls.find((message) => message.t === t);
        if (found || closedFlag) return found;
        const woke = new Promise<void>((resolve) => waiters.add(resolve));
        if ((await Promise.race([woke, deadline])) === "timeout") return undefined;
      }
    },
    session: undefined,
    sendRawControl: () => Promise.reject(new Error("not open")),
    close: () => ws.close(),
  };
  const opened = await new Promise<boolean>((resolve) => {
    ws.addEventListener("open", () => resolve(true));
    ws.addEventListener("error", () => resolve(false));
  });
  if (!opened) return result;
  const next = async () => {
    const deadline = sleep(5_000);
    while (inbox.length === 0 && !result.isClosed()) {
      const woke = new Promise<void>((resolve) => waiters.add(resolve));
      if ((await Promise.race([woke, deadline])) === "timeout") return undefined;
    }
    return inbox.shift();
  };
  const handshake = createNoiseHandshake(primitives, {
    role: "initiator",
    pattern: "XX",
    identity: options.identity,
    prologue: sshCodeNoisePrologue("XX", environmentId),
    expectedRemoteStaticKey: options.pin,
  });
  try {
    const m1 = await handshake.writeMessage();
    ws.send(new Uint8Array([0x54, 0x33, 0x45, 0x32, 1, 1, ...m1]));
    const m2 = await next();
    if (!m2 || m2[0] !== 2) return result;
    await handshake.readMessage(m2.subarray(1));
    const payload = {
      v: 1,
      vmax: 1,
      op: ORCHESTRATION_PROTOCOL_VERSION,
      client: { surface: "mobile", appVersion: "fixture" },
      ...(options.channel ? { channel: true } : {}),
    };
    const m3 = await handshake.writeMessage(encoder.encode(JSON.stringify(payload)));
    ws.send(new Uint8Array([3, ...m3]));
    const finished = await handshake.finish();
    if (finished.state !== "ready") return result;
    const session: EncryptedStreamSession = createStreamSession({
      role: "client",
      channel: options.channel === true,
      transport: finished.result.transport,
      clock: {
        now: () => performance.now(),
        schedule: (delay, run) => {
          const timer = setTimeout(run, delay);
          return () => clearTimeout(timer);
        },
      },
      sendCiphertext: (bytes) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(bytes);
      },
      onEvent: (event) => {
        if (event.type === "control") {
          controls.push(event.message);
          if (event.message.t === "ping" && options.answerPings !== false) {
            void session.sendControl({ t: "pong", n: event.message.n }).catch(() => undefined);
          }
          wakeAll();
        } else if (event.type === "response") {
          responses.push(event.head);
          wakeAll();
        }
      },
    });
    result.session = session;
    const transport = finished.result.transport;
    result.sendRawControl = async (message) => {
      ws.send(
        await transport.sendRecord({
          kind: 2,
          flags: 1,
          streamId: 0,
          data: encoder.encode(JSON.stringify(message)),
        }),
      );
    };
    deliver = (bytes) => session.receiveCiphertext(bytes);
    for (const bytes of inbox.splice(0)) deliver(bytes);
    return result;
  } catch {
    return result;
  } finally {
    handshake.close();
  }
};

const live = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.scoped(effect);

const addPhone = (server: Server) =>
  Effect.gen(function* () {
    const identity = newIdentity();
    const device = yield* server.store.addDevice(
      identity.publicKey(),
      { label: "Fixture phone", kind: "ios", enrolledVia: "key" },
      { hasLiveGrant: () => false },
    );
    return { identity, device };
  });

/** A main session that is open (`ready` seen). */
const openMain = (server: Server, identity: NoiseIdentity) =>
  Effect.promise(async () => {
    const main = await connect(server.port, { identity, pin: server.serverKey });
    if (!(await main.control("ready"))) throw new Error("main session did not open");
    return main;
  });

const grant = (main: Client, target: unknown) =>
  Effect.promise(async () => {
    const channelKey = newIdentity();
    const key = Buffer.from(channelKey.publicKey()).toString("base64");
    const before = main.controls.length;
    await main.session!.sendControl({ t: "channel", key, target });
    const deadline = performance.now() + 5_000;
    while (performance.now() < deadline) {
      const reply = main.controls.slice(before).find((message) => message.key === key);
      if (reply) return { channelKey, key, reply };
      await sleep(10);
    }
    throw new Error("no grant reply");
  });

const openChannel = (
  server: Server,
  channelKey: NoiseIdentity,
  options: { readonly answerPings?: boolean } = {},
) =>
  Effect.promise(async () => {
    const channel = await connect(server.port, {
      identity: channelKey,
      pin: server.serverKey,
      channel: true,
      ...options,
    });
    await channel.control("ready");
    return channel;
  });

const stillOpenAfter = (client: Client, ms: number) =>
  Effect.promise(async () => (await Promise.race([client.closed, sleep(ms)])) === "timeout");

const deviceTarget = { kind: "device", device: "UDID-1", interactive: true };
const previewTarget = { kind: "preview", threadId: "thread-1", tabId: "tab-1", interactive: false };
const previewHead = (query: string): RequestHead => ({
  m: "GET",
  p: `/api/preview-stream/ws?threadId=thread-1&${query}`,
  h: [],
  ws: true,
});

it.live("five sockets of one iOS device view open under one grant, and a retry reuses it", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      const { identity } = yield* addPhone(server);
      const main = yield* openMain(server, identity);
      const { channelKey, reply } = yield* grant(main, deviceTarget);
      expect(reply).toMatchObject({ t: "channel-ok", expiresIn: 60 });
      const view: Client[] = [];
      for (let index = 0; index < 5; index++) view.push(yield* openChannel(server, channelKey));
      for (const socket of view) expect(socket.controls[0]?.t).toBe("ready");
      // A dropped socket comes back under the same grant, without a new `channel`.
      view[0]!.close();
      yield* Effect.promise(() => view[0]!.closed);
      const retry = yield* openChannel(server, channelKey);
      expect(retry.controls[0]?.t).toBe("ready");
      for (const socket of [...view, retry, main]) socket.close();
    }),
  ),
);

it.live("a socket for another tab under a preview grant is closed; the main session stays", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      const { identity } = yield* addPhone(server);
      const main = yield* openMain(server, identity);
      const { channelKey } = yield* grant(main, previewTarget);
      // Control: the granted tab is admitted (answered 404 until E15b serves it), socket stays.
      const allowed = yield* openChannel(server, channelKey);
      yield* Effect.promise(() => allowed.session!.openStream(previewHead("tabId=tab-1")));
      yield* Effect.promise(async () => {
        for (let wait = 0; wait < 100 && allowed.responses.length === 0; wait++) await sleep(20);
      });
      expect(allowed.responses[0]?.s).toBe(404);
      expect(yield* stillOpenAfter(allowed, 300)).toBe(true);

      const other = yield* openChannel(server, channelKey);
      yield* Effect.promise(() => other.session!.openStream(previewHead("tabId=tab-2")));
      expect(yield* stillOpenAfter(other, 3_000)).toBe(false);
      // The channel failing leaves the main session: it still mints.
      const again = yield* grant(main, { ...previewTarget, tabId: "tab-3" });
      expect(again.reply.t).toBe("channel-ok");
      allowed.close();
      main.close();
    }),
  ),
);

it.live("interactive=1 under a watch-only grant closes the socket", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      const { identity } = yield* addPhone(server);
      const main = yield* openMain(server, identity);
      const { channelKey } = yield* grant(main, previewTarget);
      const channel = yield* openChannel(server, channelKey);
      yield* Effect.promise(() =>
        channel.session!.openStream(previewHead("tabId=tab-1&interactive=1")),
      );
      expect(yield* stillOpenAfter(channel, 3_000)).toBe(false);
      main.close();
    }),
  ),
);

it.live("a channel socket sending CONTROL channel is closed", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      const { identity } = yield* addPhone(server);
      const main = yield* openMain(server, identity);
      const { channelKey } = yield* grant(main, previewTarget);
      const channel = yield* openChannel(server, channelKey, { answerPings: false });
      expect(channel.controls[0]?.t).toBe("ready");
      // The client's own session refuses to send it on a channel; a hostile client would.
      yield* Effect.promise(() =>
        channel.sendRawControl({
          t: "channel",
          key: Buffer.from(newIdentity().publicKey()).toString("base64"),
          target: previewTarget,
        }),
      );
      expect(yield* stillOpenAfter(channel, 3_000)).toBe(false);
      main.close();
    }),
  ),
);

it.live("device removal closes every channel socket; channel-end closes only its own", () =>
  live(
    Effect.gen(function* () {
      const server = yield* startServer();
      const { identity, device } = yield* addPhone(server);
      const main = yield* openMain(server, identity);
      const ended = yield* grant(main, previewTarget);
      const kept = yield* grant(main, deviceTarget);
      const endedSocket = yield* openChannel(server, ended.channelKey);
      const keptSockets = [
        yield* openChannel(server, kept.channelKey),
        yield* openChannel(server, kept.channelKey),
      ];
      yield* Effect.promise(() => main.session!.sendControl({ t: "channel-end", key: ended.key }));
      expect(yield* stillOpenAfter(endedSocket, 3_000)).toBe(false);
      expect(endedSocket.controls.find((message) => message.t === "close")?.reason).toBe(
        "grant-expired",
      );
      for (const socket of keptSockets) expect(socket.isClosed()).toBe(false);

      yield* server.store.removeDevice(device.id);
      for (const socket of keptSockets) expect(yield* stillOpenAfter(socket, 3_000)).toBe(false);
      // And the grant is gone: a new socket is refused.
      const late = yield* openChannel(server, kept.channelKey);
      expect(late.controls.find((message) => message.t === "close")?.reason).toBe("device-unknown");
    }),
  ),
);

it.live(
  "renew from a reconnected main session keeps the open channel; a main session closing does not close it",
  () =>
    live(
      Effect.gen(function* () {
        const server = yield* startServer();
        const { identity } = yield* addPhone(server);
        const first = yield* openMain(server, identity);
        const { channelKey, key } = yield* grant(first, previewTarget);
        const channel = yield* openChannel(server, channelKey);
        first.close();
        yield* Effect.promise(() => first.closed);
        expect(yield* stillOpenAfter(channel, 300)).toBe(true);
        const second = yield* openMain(server, identity);
        yield* Effect.promise(() =>
          second.session!.sendControl({ t: "channel", key, target: previewTarget }),
        );
        expect((yield* Effect.promise(() => second.control("channel-ok")))?.key).toBe(key);
        expect(channel.isClosed()).toBe(false);
        const another = yield* openChannel(server, channelKey);
        expect(another.controls[0]?.t).toBe("ready");
        for (const socket of [channel, another, second]) socket.close();
      }),
    ),
);

/**
 * A TCP hop that answers for the client at the WebSocket layer: once the
 * session is open it sends the server unsolicited masked Pong frames.
 */
const pongingProxy = (target: number) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ port: number; server: NodeNet.Server; start: () => void }>((resolve) => {
          const upstreams: NodeNet.Socket[] = [];
          let timer: ReturnType<typeof setInterval> | undefined;
          const server = NodeNet.createServer((client) => {
            const upstream = NodeNet.connect(target, "127.0.0.1");
            upstreams.push(upstream);
            client.pipe(upstream);
            upstream.pipe(client);
            client.on("error", () => upstream.destroy());
            upstream.on("error", () => client.destroy());
            client.on("close", () => upstream.destroy());
            upstream.on("close", () => client.destroy());
          });
          server.listen(0, "127.0.0.1", () => {
            const address = server.address() as NodeNet.AddressInfo;
            resolve({
              port: address.port,
              server,
              start: () => {
                timer = setInterval(() => {
                  // FIN + opcode 0xA, masked, empty payload.
                  for (const upstream of upstreams) {
                    if (!upstream.destroyed) upstream.write(Buffer.from([0x8a, 0x80, 1, 2, 3, 4]));
                  }
                }, 50);
                server.on("close", () => clearInterval(timer));
              },
            });
          });
        }),
    ),
    ({ server }) =>
      Effect.sync(() => {
        server.close();
        server.emit("close");
      }),
  );

it.live(
  "unanswered CONTROL pings close at two intervals while WebSocket pongs from an intermediary do not keep it open",
  () =>
    live(
      Effect.gen(function* () {
        const pingMs = 400;
        const server = yield* startServer({ channelPingMs: pingMs });
        const { identity } = yield* addPhone(server);
        const main = yield* openMain(server, identity);
        const silent = yield* grant(main, previewTarget);
        const answering = yield* grant(main, { ...previewTarget, tabId: "tab-2" });
        const proxy = yield* pongingProxy(server.port);
        const viaProxy = { ...server, port: proxy.port };
        const quiet = yield* openChannel(viaProxy, silent.channelKey, { answerPings: false });
        const alive = yield* openChannel(server, answering.channelKey);
        expect(quiet.controls[0]?.t).toBe("ready");
        proxy.start();
        const started = performance.now();
        yield* Effect.promise(() => Promise.race([quiet.closed, sleep(5_000)]));
        const elapsed = performance.now() - started;
        expect(quiet.isClosed()).toBe(true);
        // Two intervals (the second ping goes unanswered), not one, not forever.
        expect(elapsed).toBeGreaterThanOrEqual(pingMs * 2 - 150);
        expect(elapsed).toBeLessThan(pingMs * 2 + 1_000);
        expect(quiet.controls.filter((message) => message.t === "ping").length).toBeGreaterThan(1);
        // Control: a client that answers stays open well past that.
        expect(alive.isClosed()).toBe(false);
        expect(yield* stillOpenAfter(alive, pingMs * 2)).toBe(true);
        alive.close();
        main.close();
      }),
    ),
  20_000,
);
