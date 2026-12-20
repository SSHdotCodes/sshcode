// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Raw TCP WebSocket framing to exercise wire-level edge cases against the real Node server.
import * as NodeCrypto from "node:crypto";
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
import { createStreamSession } from "@t3tools/shared/e2e/streams";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpRouter, HttpServer } from "effect/http";

import * as Secrets from "../auth/ServerSecretStore.ts";
import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import * as Config from "../config.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as AgentTokenCost from "../provider/AgentTokenCost.ts";
import * as ProviderMaintenanceRunner from "../provider/providerMaintenanceRunner.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadUsageService from "../usage/ThreadUsageService.ts";
import * as Devices from "./E2eDeviceStore.ts";
import * as Enrollment from "./E2eEnrollment.ts";
import {
  E2E_SOCKET_PATH,
  HalfOpenTables,
  WireFrames,
  innerRpcSocket,
  serveE2eSocket,
} from "./E2eSocket.ts";
import * as E2eSocketRoute from "./E2eSocketRoute.ts";

const primitives = nodeNoisePrimitives;
const environmentId = EnvironmentId.make("e2e-socket-review-2");
const encoder = new TextEncoder();

const newIdentity = () => {
  const raw = primitives.randomBytes(32);
  try {
    return new NoiseIdentity(primitives, raw);
  } finally {
    raw.fill(0);
  }
};

const concat = (prefix: ReadonlyArray<number>, bytes: Uint8Array) => {
  const out = new Uint8Array(prefix.length + bytes.length);
  out.set(prefix);
  out.set(bytes, prefix.length);
  return out;
};

const payload3 = (extra: Record<string, unknown> = {}) => ({
  v: 1,
  vmax: 1,
  op: ORCHESTRATION_PROTOCOL_VERSION,
  client: { surface: "mobile", appVersion: "fixture" },
  ...extra,
});

/** Encode a masked RFC 6455 client frame. */
const encodeClientFrame = (opcode: number, fin: boolean, payload: Uint8Array): Buffer => {
  const mask = NodeCrypto.randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65_536) {
    header = Buffer.alloc(8);
    header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i]! ^ mask[i & 3]!;
  }
  return Buffer.concat([header, masked]);
};

const upgradeHttpRequest = () =>
  `GET ${E2E_SOCKET_PATH} HTTP/1.1\r\n` +
  `Host: 127.0.0.1\r\n` +
  `Connection: Upgrade\r\n` +
  `Upgrade: websocket\r\n` +
  `Sec-WebSocket-Version: 13\r\n` +
  `Sec-WebSocket-Key: MDEyMzQ1Njc4OWFiY2RlZg==\r\n\r\n`;

interface RawWsFrame {
  readonly opcode: number;
  readonly fin: boolean;
  readonly payload: Buffer;
}

/** Minimal raw TCP WebSocket client supporting half-open TCP holds and custom framing. */
const openRawWs = async (port: number, options: { readonly allowHalfOpen?: boolean } = {}) => {
  const socket = NodeNet.connect({
    port,
    host: "127.0.0.1",
    allowHalfOpen: options.allowHalfOpen ?? false,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });

  let buf = Buffer.alloc(0);
  let upgraded = false;
  let closed = false;
  const frames: RawWsFrame[] = [];
  let wake: (() => void) | undefined;
  const notify = () => {
    const fn = wake;
    wake = undefined;
    fn?.();
  };

  let resolveUpgrade!: (head: string) => void;
  const upgradeDone = new Promise<string>((resolve) => {
    resolveUpgrade = resolve;
  });
  let resolveClose!: () => void;
  const closedDone = new Promise<void>((resolve) => {
    resolveClose = resolve;
  });

  const parseFrames = () => {
    while (buf.length >= 2) {
      const b0 = buf[0]!;
      const b1 = buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      let offset = 2;
      let len = b1 & 0x7f;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      if (buf.length < offset + len) return;
      const payload = Buffer.from(buf.subarray(offset, offset + len));
      buf = buf.subarray(offset + len);
      frames.push({ opcode, fin, payload });
    }
  };

  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    if (!upgraded) {
      const end = buf.indexOf("\r\n\r\n");
      if (end === -1) return;
      const head = buf.subarray(0, end + 4).toString("latin1");
      buf = buf.subarray(end + 4);
      upgraded = true;
      resolveUpgrade(head);
    }
    parseFrames();
    notify();
  });
  socket.on("close", () => {
    closed = true;
    resolveClose();
    notify();
  });
  socket.on("error", () => {
    // Expected when server destroys TCP socket (RST).
  });

  socket.write(Buffer.from(upgradeHttpRequest(), "latin1"));
  const head = await upgradeDone;
  if (!head.startsWith("HTTP/1.1 101 ")) {
    socket.destroy();
    throw new Error(`Upgrade failed: ${head.split("\r\n")[0]}`);
  }

  const nextFrame = async (ms = 3_000): Promise<RawWsFrame | undefined> => {
    const deadline = performance.now() + ms;
    while (frames.length === 0) {
      if (closed) return undefined;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return undefined;
      await Promise.race([
        new Promise<void>((resolve) => {
          wake = resolve;
        }),
        new Promise<void>((resolve) => setTimeout(resolve, remaining)),
      ]);
    }
    return frames.shift();
  };

  const nextBinary = async (ms = 3_000): Promise<Buffer | undefined> => {
    while (true) {
      const f = await nextFrame(ms);
      if (!f) return undefined;
      if (f.opcode === 0x02) return f.payload;
      if (f.opcode === 0x08) return undefined;
    }
  };

  return {
    socket,
    isClosed: () => closed,
    closedDone,
    nextFrame,
    nextBinary,
    write: (data: Buffer) => socket.write(data),
    destroy: () => socket.destroy(),
  };
};

const environment = Layer.succeed(Environment.ServerEnvironment, {
  getEnvironmentId: Effect.succeed(environmentId),
  getDescriptor: Effect.die("unused"),
});

const startServer = () =>
  Effect.gen(function* () {
    const probe = { rpcSessions: 0, rpcActive: 0 };
    const tables = new HalfOpenTables();
    const route = HttpRouter.add(
      "GET",
      E2E_SOCKET_PATH,
      serveE2eSocket({
        tables,
        serveRpc: () =>
          Effect.gen(function* () {
            probe.rpcSessions++;
            probe.rpcActive++;
            return yield* Effect.never;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                probe.rpcActive--;
              }),
            ),
          ),
      }),
    );
    const core = Enrollment.layer.pipe(
      Layer.provideMerge(Devices.layer.pipe(Layer.provide(Secrets.layer))),
    );
    const services = yield* Layer.build(
      HttpRouter.serve(route, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provideMerge(core),
        Layer.provideMerge(
          NodeHttpServer.layer(() => NodeHttp.createServer(), {
            port: 0,
            host: "127.0.0.1",
            websocket: { perMessageDeflate: true },
          }),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            Config.layerTest(process.cwd(), { prefix: "t3-e2e-review2-" }).pipe(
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
    if (!("port" in address)) return yield* Effect.die("Expected TCP port");
    const store = Context.get(services, Devices.E2eDeviceStore);
    const serverKey = yield* store.withIdentity((id) => id.publicKey());
    return { port: address.port, probe, tables, store, serverKey };
  });

const addDevice = (store: Devices.E2eDeviceStore["Service"]) =>
  Effect.gen(function* () {
    const identity = newIdentity();
    const device = yield* store.addDevice(
      identity.publicKey(),
      { label: "Review2 phone", kind: "ios", enrolledVia: "key" },
      { hasLiveGrant: () => false },
    );
    return { identity, device };
  });

// --- H1: ws protocol error in OPEN lingers 30 s and keeps serveRpc alive ---

it.live(
  "REGRESSION [R2-H1]: ws protocol error (unmasked frame) in OPEN drops TCP and stops serveRpc within 1.5 s",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startServer();
        const { identity } = yield* addDevice(server.store);
        // allowHalfOpen: true models a peer that ignores server FIN / close frame and keeps TCP open.
        const raw = yield* Effect.promise(() => openRawWs(server.port, { allowHalfOpen: true }));
        const handshake = createNoiseHandshake(primitives, {
          role: "initiator",
          pattern: "XX",
          identity,
          prologue: sshCodeNoisePrologue("XX", environmentId),
          expectedRemoteStaticKey: server.serverKey,
        });
        try {
          const m1 = concat(
            [0x54, 0x33, 0x45, 0x32, 1, 1],
            yield* Effect.promise(() => handshake.writeMessage()),
          );
          raw.write(encodeClientFrame(0x02, true, m1));
          const m2 = yield* Effect.promise(() => raw.nextBinary(2_000));
          expect(m2?.[0]).toBe(2);
          yield* Effect.promise(() => handshake.readMessage(m2!.subarray(1)));
          const m3 = concat(
            [3],
            yield* Effect.promise(() =>
              handshake.writeMessage(encoder.encode(JSON.stringify(payload3()))),
            ),
          );
          raw.write(encodeClientFrame(0x02, true, m3));
          const ready = yield* Effect.promise(() => raw.nextBinary(2_000));
          expect(ready).toBeDefined();
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 50)));
          expect(server.probe.rpcActive).toBe(1);

          // Send an unmasked 0-byte binary frame (invalid per RFC 6455 §5.1) and keep our TCP half open.
          raw.write(Buffer.from([0x82, 0x00]));
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 1_500)));
          expect(server.probe.rpcActive).toBe(0);
          expect(raw.isClosed()).toBe(true);
        } finally {
          handshake.close();
          raw.destroy();
        }
      }),
    ),
);

// --- M1: innerRpcSocket.push overcounts strings 3x, killing a single valid 14 MB RPC ---

it("REGRESSION [R2-M1]: innerRpcSocket.push accepts a single valid 14 MB text RPC on an empty queue", () => {
  const inner = innerRpcSocket({
    writeRpc: async () => undefined,
    close: () => undefined,
  });
  // A-E3.5: a 14,000,000-character ASCII attachment fits inside the 16 MiB client-to-server RPC limit.
  const ok = inner.push("a".repeat(14_000_000));
  expect(ok).toBe(true);
});

// --- M3: Plain HTTP GET /api/e2e/ws with Upgrade: websocket (no Connection: Upgrade) answers 204 ---

it.live(
  "REGRESSION [R2-M3]: non-upgrade GET /api/e2e/ws with Upgrade: websocket header does not answer 204",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const standIns = Layer.mergeAll(
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
          Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
          Layer.mock(PullRequestService.PullRequestService)({}),
          Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
          Layer.mock(ThreadUsageService.ThreadUsageService)({}),
          Layer.mock(AgentTokenCost.AgentTokenCost)({}),
          Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
          Layer.succeed(SqlClient.SqlClient, {} as SqlClient.SqlClient),
          Layer.mock(Devices.E2eDeviceStore)({}),
          Layer.mock(Enrollment.E2eEnrollment)({}),
          environment,
        );
        const on = E2eSocketRoute.layer as unknown as Layer.Layer<
          never,
          never,
          ServerSettings.ServerSettingsService | HttpRouter.HttpRouter
        >;
        const services = yield* Layer.build(
          HttpRouter.serve(on, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(
            Layer.provide(ServerSettings.layerTest({ e2eSocket: true })),
            Layer.provide(standIns as unknown as Layer.Layer<never>),
            Layer.provideMerge(
              NodeHttpServer.layer(() => NodeHttp.createServer(), {
                port: 0,
                host: "127.0.0.1",
              }),
            ),
          ),
        );
        const address = Context.get(services, HttpServer.HttpServer).address;
        if (!("port" in address)) return yield* Effect.die("Expected TCP port");
        const response = yield* Effect.promise(
          () =>
            new Promise<string>((resolve, reject) => {
              const sock = NodeNet.connect(address.port, "127.0.0.1");
              const chunks: Buffer[] = [];
              sock.on("data", (chunk) => chunks.push(chunk));
              sock.on("close", () => resolve(Buffer.concat(chunks).toString("latin1")));
              sock.on("error", reject);
              // Upgrade: websocket WITHOUT Connection: Upgrade -> Node emits 'request', not 'upgrade'.
              sock.on("connect", () =>
                sock.write(
                  `GET ${E2E_SOCKET_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: close\r\n\r\n`,
                ),
              );
            }),
        );
        const status = Number(/^HTTP\/1\.1 (\d{3}) /.exec(response)?.[1] ?? 0);
        expect(status).toBeGreaterThanOrEqual(400);
      }),
    ),
);

// --- L1: Unconditional server->client DEFLATE fails on uncompressible 16.5 MiB message ---

it.live(
  "REGRESSION [R2-L1]: innerRpcSocket falls back to uncompressed when deflated RPC exceeds 16 MiB compressed cap",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const initiatorId = newIdentity();
        const responderId = newIdentity();
        const init = createNoiseHandshake(primitives, {
          role: "initiator",
          pattern: "XX",
          identity: initiatorId,
          prologue: sshCodeNoisePrologue("XX", environmentId),
          expectedRemoteStaticKey: responderId.publicKey(),
        });
        const resp = createNoiseHandshake(primitives, {
          role: "responder",
          pattern: "XX",
          identity: responderId,
          prologue: sshCodeNoisePrologue("XX", environmentId),
        });
        try {
          const m1 = yield* Effect.promise(() => init.writeMessage());
          yield* Effect.promise(() => resp.readMessage(m1));
          const m2 = yield* Effect.promise(() => resp.writeMessage());
          yield* Effect.promise(() => init.readMessage(m2));
          const m3 = yield* Effect.promise(() => init.writeMessage());
          yield* Effect.promise(() => resp.readMessage(m3));
          const serverDone = yield* Effect.promise(() => resp.finish());
          const clientDone = yield* Effect.promise(() => init.finish());
          if (serverDone.state !== "ready" || clientDone.state !== "ready") {
            return yield* Effect.die("Expected ready");
          }
          clientDone.result.transport.close();
          const session = createStreamSession({
            role: "server",
            transport: serverDone.result.transport,
            clock: {
              now: () => performance.now(),
              schedule: (delay, run) => {
                const t = setTimeout(run, delay);
                return () => clearTimeout(t);
              },
            },
            sendCiphertext: () => undefined,
            onEvent: () => undefined,
          });
          try {
            const inner = innerRpcSocket(session, { deflate: true });
            const writer = yield* inner.socket.writer;
            // 16.5 MiB of incompressible random bytes: valid uncompressed (<= 128 MiB),
            // but deflateRawSync produces > 16 MiB (> WS_MESSAGE_MAX_COMPRESSED_BYTES).
            const incompressible = new Uint8Array(NodeCrypto.randomBytes(16.5 * 1024 * 1024));
            // The write is admitted and waits on the session window; it must not have
            // failed (as an over-cap DEFLATE would) by the time we look, before closing.
            const fiber = yield* Effect.forkChild(writer.write(incompressible));
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 50)));
            const early = fiber.pollUnsafe();
            const queued = session.stats().rpcQueuedBytes;
            session.close();
            expect(early !== undefined && Exit.isFailure(early)).toBe(false);
            expect(queued).toBeGreaterThan(0);
          } finally {
            session.close();
          }
        } finally {
          init.close();
          resp.close();
        }
      }),
    ),
);

// --- L2: WireFrames.check() does not sticky-fail after returning false ---

it("REGRESSION [R2-L2]: WireFrames.check returns false on every call after a bound is broken", () => {
  const wire = new WireFrames();
  // Announce a 60,000-byte message 1 (> 54 B).
  expect(wire.check(Buffer.from([0x82, 0x80 | 126, 0xea, 0x60, 1, 2, 3, 4]))).toBe(false);
  // Per WireFrames.check JSDoc: "false once a bound is broken (and on every call after)".
  expect(wire.check(Buffer.from([0x82, 0x80, 1, 2, 3, 4]))).toBe(false);
});
