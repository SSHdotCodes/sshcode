// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Raw TCP WebSocket framing to exercise wire-level edge cases against the real Node server.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import { deriveEnrollmentPsk, parseEnrollmentCode } from "@t3tools/shared/e2e/enrollment";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
} from "@t3tools/shared/e2e/noise";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Socket from "effect/socket/Socket";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";

import { E2eRequestSession } from "../auth/E2eRequestSession.ts";
import * as OwnerSession from "../auth/OwnerSession.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Config from "../config.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import * as Devices from "./E2eDeviceStore.ts";
import * as Enrollment from "./E2eEnrollment.ts";
import {
  E2E_SOCKET_PATH,
  E2eChannelGrants,
  HalfOpenTables,
  serveE2eSocket,
  type E2eSessionContext,
  type E2eSocketOptions,
  type PreviewChannel,
  type SessionLogin,
} from "./E2eSocket.ts";

const primitives = nodeNoisePrimitives;
const environmentId = EnvironmentId.make("e2e-socket-review-3");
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
    // Expected when server resets TCP socket.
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
    frames,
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

const startServer = (
  options: {
    readonly grants?: E2eChannelGrants["Service"];
    readonly authenticateSession?: E2eSocketOptions<never>["authenticateSession"];
    readonly servePreview?: (channel: PreviewChannel) => Effect.Effect<void>;
    readonly onRpc?: (context: E2eSessionContext, socket: Socket.Socket) => Effect.Effect<void>;
    readonly exitAfterOnRpc?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const probe = {
      rpcSessions: 0,
      rpcActive: 0,
      httpHits: [] as number[],
    };
    const tables = new HalfOpenTables();
    const route = Layer.effectDiscard(
      Effect.gen(function* () {
        const router = yield* HttpRouter.HttpRouter;
        yield* router.add(
          "GET",
          "/api/assets/*",
          Effect.gen(function* () {
            const inside = yield* Effect.serviceOption(E2eRequestSession);
            if (Option.isNone(inside)) return HttpServerResponse.empty({ status: 401 });
            probe.httpHits.push(performance.now());
            return HttpServerResponse.text("ok");
          }),
        );
        yield* router.add(
          "GET",
          E2E_SOCKET_PATH,
          serveE2eSocket({
            tables,
            router,
            ...(options.authenticateSession
              ? { authenticateSession: options.authenticateSession }
              : {}),
            ...(options.servePreview ? { servePreview: options.servePreview } : {}),
            serveRpc: (context, socket) =>
              Effect.gen(function* () {
                probe.rpcSessions++;
                probe.rpcActive++;
                if (options.onRpc) yield* options.onRpc(context, socket);
                if (options.exitAfterOnRpc) return;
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
      }),
    );
    const core = Enrollment.layer.pipe(
      Layer.provideMerge(Devices.layer.pipe(Layer.provide(Secrets.layer))),
    );
    const services = yield* Layer.build(
      HttpRouter.serve(route, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provideMerge(core),
        Layer.provide(
          options.grants ? Layer.succeed(E2eChannelGrants, options.grants) : Layer.empty,
        ),
        Layer.provideMerge(
          NodeHttpServer.layer(() => NodeHttp.createServer(), {
            port: 0,
            host: "127.0.0.1",
            websocket: { perMessageDeflate: true },
          }),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            Config.layerTest(process.cwd(), { prefix: "t3-e2e-review3-" }).pipe(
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
    const enrollment = Context.get(services, Enrollment.E2eEnrollment);
    const serverKey = yield* store.withIdentity((id) => id.publicKey());
    return { port: address.port, probe, tables, store, enrollment, serverKey };
  });

const addDevice = (store: Devices.E2eDeviceStore["Service"]) =>
  Effect.gen(function* () {
    const identity = newIdentity();
    const device = yield* store.addDevice(
      identity.publicKey(),
      { label: "Review3 phone", kind: "ios", enrolledVia: "key" },
      { hasLiveGrant: () => false },
    );
    return { identity, device };
  });

const openHandshake = (
  port: number,
  serverKey: Uint8Array,
  identity: NoiseIdentity,
  options: { readonly allowHalfOpen?: boolean } = {},
) =>
  Effect.gen(function* () {
    const raw = yield* Effect.promise(() => openRawWs(port, options));
    const handshake = createNoiseHandshake(primitives, {
      role: "initiator",
      pattern: "XX",
      identity,
      prologue: sshCodeNoisePrologue("XX", environmentId),
      expectedRemoteStaticKey: serverKey,
    });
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
    return { raw, handshake };
  });

// --- H1: Peer valid WS Close frame in OPEN with half-open TCP lingers 30 s with live serveRpc ---

it.live(
  "REGRESSION [R3-H1]: peer WS Close frame in OPEN with half-open TCP drops socket and stops serveRpc within 1.5 s",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startServer();
        const { identity } = yield* addDevice(server.store);
        const { raw, handshake } = yield* openHandshake(server.port, server.serverKey, identity, {
          allowHalfOpen: true,
        });
        try {
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 50)));
          expect(server.probe.rpcActive).toBe(1);

          // Valid masked 0-byte WS Close frame (RFC 6455 §5.5.1), holding TCP half open.
          raw.write(Buffer.from([0x88, 0x80, 0, 0, 0, 0]));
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

// --- M1: dropSocket resolves `gone` before `resetAndDestroy()`, writing ws.close(1000) and losing RST after >= 128 KiB ---

it.live(
  "REGRESSION [R3-M1]: WireFrames drop in OPEN after >= 128 KiB sent resets TCP without sending a 1000 close frame",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startServer({
          onRpc: (_ctx, socket) =>
            Effect.gen(function* () {
              const writer = yield* socket.writer;
              // Write 200 KiB of incompressible bytes so DEFLATE falls back and the server
              // actually puts its initial 128 KiB session window on the TCP socket.
              yield* writer
                .write(new Uint8Array(NodeCrypto.randomBytes(200 * 1024)))
                .pipe(Effect.ignore);
            }).pipe(Effect.scoped),
        });
        const { identity } = yield* addDevice(server.store);
        // Normal TCP socket (allowHalfOpen: false): peer reads server data, does not send a WS close reply.
        const { raw, handshake } = yield* openHandshake(server.port, server.serverKey, identity, {
          allowHalfOpen: false,
        });
        try {
          // Wait for the server's 128 KiB outbound window to arrive on the client socket.
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 100)));
          expect(server.probe.rpcActive).toBe(1);

          // Send a valid-header oversized frame (20,480 B > MAX_OPEN_MESSAGE_BYTES = 16,432) so WireFrames calls dropSocket().
          raw.write(Buffer.from([0x82, 0x80 | 126, 0x50, 0x00, 0, 0, 0, 0, 1, 2, 3, 4]));
          const closedWithin1s = yield* Effect.promise(() =>
            Promise.race([
              raw.closedDone.then(() => true),
              new Promise<boolean>((r) => setTimeout(() => r(false), 1_000)),
            ]),
          );
          const closeFrames = raw.frames.filter((f) => f.opcode === 0x08);
          expect({
            closedWithin1s,
            closeCodes: closeFrames.map((f) => f.payload.readUInt16BE(0)),
          }).toEqual({
            closedWithin1s: true,
            closeCodes: [],
          });
        } finally {
          handshake.close();
          raw.destroy();
        }
      }),
    ),
);

// --- M2a: Between dropSocket() and setImmediate, AWAIT_M1 still writes M2 on a dropped socket ---

it.live(
  "REGRESSION [R3-M2a]: coalesced [valid M1][oversized frame] does not write Message 2 after dropSocket",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startServer();
        const { identity } = yield* addDevice(server.store);
        const raw = yield* Effect.promise(() => openRawWs(server.port));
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
          const m1Frame = encodeClientFrame(0x02, true, m1);
          // Second frame header announces 60,000 B (> MAX_M3_BYTES = 4096) in the SAME TCP write.
          const badHeader = Buffer.concat([
            Buffer.from([0x82, 0x80 | 126, 0xea, 0x60, 1, 2, 3, 4]),
            Buffer.alloc(32),
          ]);
          raw.write(Buffer.concat([m1Frame, badHeader]));
          yield* Effect.promise(() =>
            Promise.race([raw.closedDone, new Promise<void>((r) => setTimeout(r, 1_000))]),
          );
          const binaryReplies = raw.frames.filter((f) => f.opcode === 0x02);
          expect(binaryReplies).toEqual([]);
        } finally {
          handshake.close();
          raw.destroy();
        }
      }),
    ),
);

// --- M2b: Between dropSocket() and setImmediate, AWAIT_M3 still runs finishM3 and consumes a channel grant ---

it.live(
  "REGRESSION [R3-M2b]: coalesced [valid channel M3][early 3rd frame] does not run finishM3 or consume the grant",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let takeCalls = 0;
        let grantDeviceId = "";
        const server = yield* startServer({
          grants: {
            has: () => false,
            open: () =>
              Effect.sync(() => {
                takeCalls++;
                return {
                  kind: "open" as const,
                  grant: {
                    deviceId: grantDeviceId,
                    scopes: [AuthOrchestrationReadScope],
                    channelTarget: "preview" as const,
                    revoked: Effect.never,
                    allows: () => Effect.succeed(false),
                  },
                };
              }),
            request: () => Effect.succeed({ t: "channel-refused", reason: "target" }),
            sessionClosed: () => Effect.void,
          },
        });
        const { device } = yield* addDevice(server.store);
        grantDeviceId = device.id;
        const channelIdentity = newIdentity();
        const raw = yield* Effect.promise(() => openRawWs(server.port));
        const handshake = createNoiseHandshake(primitives, {
          role: "initiator",
          pattern: "XX",
          identity: channelIdentity,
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
              handshake.writeMessage(encoder.encode(JSON.stringify(payload3({ channel: true })))),
            ),
          );
          // Coalesce valid M3 + illegal 3rd data frame before `ready` in ONE TCP write.
          const m3Frame = encodeClientFrame(0x02, true, m3);
          const earlyThirdFrame = encodeClientFrame(0x02, true, Buffer.from([1, 2, 3, 4]));
          raw.write(Buffer.concat([m3Frame, earlyThirdFrame]));
          yield* Effect.promise(() =>
            Promise.race([raw.closedDone, new Promise<void>((r) => setTimeout(r, 1_000))]),
          );
          // Give any in-flight finishM3 promise a moment to settle if it was erroneously started.
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 100)));
          expect(takeCalls).toBe(0);
        } finally {
          handshake.close();
          raw.destroy();
        }
      }),
    ),
);

// --- Part 2A: Removed/revoked/signed-out peer that stopped reading cannot run requests during refuse ---

const openSession = (
  port: number,
  serverKey: Uint8Array,
  identity: NoiseIdentity,
  extraPayload: Record<string, unknown> = {},
) =>
  Effect.gen(function* () {
    const raw = yield* Effect.promise(() => openRawWs(port));
    const handshake = createNoiseHandshake(primitives, {
      role: "initiator",
      pattern: "XX",
      identity,
      prologue: sshCodeNoisePrologue("XX", environmentId),
      expectedRemoteStaticKey: serverKey,
    });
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
        handshake.writeMessage(encoder.encode(JSON.stringify(payload3(extraPayload)))),
      ),
    );
    raw.write(encodeClientFrame(0x02, true, m3));
    const finished = yield* Effect.promise(() => handshake.finish());
    if (finished.state !== "ready") return yield* Effect.die("Expected ready handshake");
    const transport = finished.result.transport;
    const readyFrame = yield* Effect.promise(() => raw.nextBinary(2_000));
    expect(readyFrame).toBeDefined();
    const ready = JSON.parse(
      new TextDecoder().decode(
        (yield* Effect.promise(() => transport.receiveRecord(readyFrame!))).data,
      ),
    );
    expect(ready.t).toBe("ready");
    return { raw, transport, handshake };
  });

const floodUntilBacklogged = (
  raw: Awaited<ReturnType<typeof openRawWs>>,
  sendRecord: (record: {
    kind: number;
    flags: number;
    streamId: number;
    data: Uint8Array;
  }) => Effect.Effect<void>,
  writtenCount: () => number,
) =>
  Effect.gen(function* () {
    raw.socket.pause();
    const credit = new Uint8Array(4);
    new DataView(credit.buffer).setUint32(0, 64 * 1024);
    let still = 0;
    let acks = 0;
    while (still < 3 && acks < 2_000 && !raw.isClosed()) {
      const before = writtenCount();
      yield* sendRecord({ kind: 7, flags: 0, streamId: 0, data: credit });
      acks++;
      for (let i = 0; i < 25 && writtenCount() === before; i++) {
        yield* Effect.promise(() => new Promise<void>((r) => setTimeout(r, 2)));
      }
      still = writtenCount() === before ? still + 1 : 0;
    }
    yield* Effect.promise(() => new Promise<void>((r) => setTimeout(r, 50)));
  });

it.live(
  "REGRESSION [P2-device]: removed device that stopped reading cannot run HTTP or RPC requests and drops at once",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let written = 0;
        const rpcReceivedAt: number[] = [];
        const server = yield* startServer({
          onRpc: (_context, socket) =>
            Effect.gen(function* () {
              const reader = yield* socket.reader;
              const writer = yield* socket.writer;
              yield* Effect.forkScoped(
                Effect.forever(
                  Effect.flatMap(reader.pull, () =>
                    Effect.sync(() => {
                      rpcReceivedAt.push(performance.now());
                    }),
                  ),
                ).pipe(Effect.ignore),
              );
              while (true) {
                yield* writer.write(new Uint8Array(NodeCrypto.randomBytes(64 * 1024)));
                written++;
              }
            }).pipe(Effect.scoped, Effect.ignore),
        });
        const { identity, device } = yield* addDevice(server.store);
        const { raw, transport, handshake } = yield* openSession(
          server.port,
          server.serverKey,
          identity,
        );
        try {
          const send = (record: Parameters<typeof transport.sendRecord>[0]) =>
            Effect.promise(async () => {
              raw.write(encodeClientFrame(0x02, true, await transport.sendRecord(record)));
            });
          yield* floodUntilBacklogged(raw, send, () => written);
          expect(server.probe.rpcActive).toBe(1);
          const removedAt = performance.now();
          yield* server.store.removeDevice(device.id);
          for (let i = 0; i < 6; i++) {
            yield* send({
              kind: 3,
              flags: 1,
              streamId: 1 + i * 2,
              data: encoder.encode(
                JSON.stringify({ m: "GET", p: `/api/assets/${i}`, h: [], ws: false }),
              ),
            });
            yield* send({
              kind: 1,
              flags: 3,
              streamId: 0,
              data: encoder.encode(`{"rpc":${i}}`),
            });
            yield* Effect.promise(() => new Promise<void>((r) => setTimeout(r, 50)));
          }
          expect(server.probe.httpHits.filter((at) => at > removedAt)).toEqual([]);
          expect(rpcReceivedAt.filter((at) => at > removedAt)).toEqual([]);
          // Backlogged socket drops immediately rather than waiting REFUSE_MS (1,000 ms).
          expect(server.probe.rpcActive).toBe(0);
          const deadline = performance.now() + 400;
          while (!raw.isClosed() && performance.now() < deadline) {
            raw.socket.resume();
            yield* Effect.promise(() => new Promise<void>((r) => setTimeout(r, 10)));
          }
          expect(raw.isClosed()).toBe(true);
        } finally {
          handshake.close();
          transport.close();
          raw.destroy();
        }
      }),
    ),
  30_000,
);

it.live(
  "REGRESSION [P2-session]: signed-out session-mode login that stopped reading cannot run HTTP or RPC requests and drops at once",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let written = 0;
        const rpcReceivedAt: number[] = [];
        const loginInvalidated = yield* Deferred.make<void>();
        const login: SessionLogin = {
          session: {
            sessionId: AuthSessionId.make("sess-p2"),
            subject: "cloud-user:p2",
            method: "bearer-access-token",
            scopes: AuthStandardClientScopes,
          },
          invalidated: Deferred.await(loginInvalidated),
        };
        const server = yield* startServer({
          authenticateSession: () => Effect.succeed(login),
          onRpc: (_context, socket) =>
            Effect.gen(function* () {
              const reader = yield* socket.reader;
              const writer = yield* socket.writer;
              yield* Effect.forkScoped(
                Effect.forever(
                  Effect.flatMap(reader.pull, () =>
                    Effect.sync(() => {
                      rpcReceivedAt.push(performance.now());
                    }),
                  ),
                ).pipe(Effect.ignore),
              );
              while (true) {
                yield* writer.write(new Uint8Array(NodeCrypto.randomBytes(64 * 1024)));
                written++;
              }
            }).pipe(Effect.scoped, Effect.ignore),
        });
        const identity = newIdentity();
        const { raw, transport, handshake } = yield* openSession(
          server.port,
          server.serverKey,
          identity,
          { session: { url: "/ws?wsTicket=t", dpop: "p" } },
        );
        try {
          const send = (record: Parameters<typeof transport.sendRecord>[0]) =>
            Effect.promise(async () => {
              raw.write(encodeClientFrame(0x02, true, await transport.sendRecord(record)));
            });
          yield* floodUntilBacklogged(raw, send, () => written);
          const signedOutAt = performance.now();
          yield* Deferred.succeed(loginInvalidated, undefined);
          yield* Effect.promise(() => new Promise<void>((r) => setTimeout(r, 20)));
          for (let i = 0; i < 6; i++) {
            yield* send({
              kind: 3,
              flags: 1,
              streamId: 1 + i * 2,
              data: encoder.encode(
                JSON.stringify({ m: "GET", p: `/api/assets/${i}`, h: [], ws: false }),
              ),
            });
            yield* send({
              kind: 1,
              flags: 3,
              streamId: 0,
              data: encoder.encode(`{"rpc":${i}}`),
            });
            yield* Effect.promise(() => new Promise<void>((r) => setTimeout(r, 50)));
          }
          expect(server.probe.httpHits.filter((at) => at > signedOutAt)).toEqual([]);
          expect(rpcReceivedAt.filter((at) => at > signedOutAt)).toEqual([]);
          expect(server.probe.rpcActive).toBe(0);
        } finally {
          handshake.close();
          transport.close();
          raw.destroy();
        }
      }),
    ),
  30_000,
);

it.live(
  "REGRESSION [P2-channel]: revoked channel whose peer stopped reading stops handling messages and drops at once",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let written = 0;
        const previewMessagesAt: number[] = [];
        const grantRevoked = yield* Deferred.make<void>();
        const channelReady = yield* Deferred.make<void>();
        const login: SessionLogin = {
          session: {
            sessionId: AuthSessionId.make("sess-ch-p2"),
            subject: "cloud-user:ch-p2",
            method: "bearer-access-token",
            scopes: AuthStandardClientScopes,
          },
          invalidated: Effect.never,
        };
        const server = yield* startServer({
          grants: {
            has: () => false,
            open: () =>
              Effect.succeed({
                kind: "open" as const,
                grant: {
                  login,
                  deviceId: "sess-ch-p2",
                  scopes: AuthStandardClientScopes,
                  channelTarget: "preview" as const,
                  revoked: Deferred.await(grantRevoked),
                  allows: () => Effect.succeed(true),
                },
              }),
            request: () => Effect.succeed({ t: "channel-refused", reason: "target" }),
            sessionClosed: () => Effect.void,
          },
          servePreview: (channel) =>
            Effect.gen(function* () {
              yield* Effect.promise(() => channel.stream.respond({ s: 101 }));
              yield* Deferred.succeed(channelReady, undefined);
              yield* Effect.forkScoped(
                Effect.forever(
                  Effect.flatMap(Queue.take(channel.messages), (event) =>
                    Effect.sync(() => {
                      event.take();
                      previewMessagesAt.push(performance.now());
                    }),
                  ),
                ),
              );
              while (true) {
                yield* Effect.promise(() =>
                  channel.stream.writeMessage(new Uint8Array(NodeCrypto.randomBytes(64 * 1024))),
                );
                written++;
              }
            }).pipe(Effect.scoped, Effect.ignore),
        });
        const channelIdentity = newIdentity();
        const { raw, transport, handshake } = yield* openSession(
          server.port,
          server.serverKey,
          channelIdentity,
          { channel: true },
        );
        try {
          const send = (record: Parameters<typeof transport.sendRecord>[0]) =>
            Effect.promise(async () => {
              raw.write(encodeClientFrame(0x02, true, await transport.sendRecord(record)));
            });
          yield* send({
            kind: 3,
            flags: 0,
            streamId: 1,
            data: encoder.encode(
              JSON.stringify({ m: "GET", p: "/api/preview/stream", h: [], ws: true }),
            ),
          });
          yield* Deferred.await(channelReady);
          // Pause reading and feed both session credit (stream 0) and stream 1 credit.
          raw.socket.pause();
          const credit = new Uint8Array(4);
          new DataView(credit.buffer).setUint32(0, 64 * 1024);
          let still = 0;
          let acks = 0;
          while (still < 3 && acks < 2_000 && !raw.isClosed()) {
            const before = written;
            yield* send({ kind: 7, flags: 0, streamId: 0, data: credit });
            yield* send({ kind: 7, flags: 0, streamId: 1, data: credit });
            acks++;
            for (let i = 0; i < 25 && written === before; i++) {
              yield* Effect.promise(() => new Promise<void>((r) => setTimeout(r, 2)));
            }
            still = written === before ? still + 1 : 0;
          }
          yield* Effect.promise(() => new Promise<void>((r) => setTimeout(r, 50)));
          const revokedAt = performance.now();
          yield* Deferred.succeed(grantRevoked, undefined);
          raw.socket.resume();
          const closedInMs = yield* Effect.promise(async () => {
            await Promise.race([raw.closedDone, new Promise<void>((r) => setTimeout(r, 1_500))]);
            return performance.now() - revokedAt;
          });
          expect(raw.isClosed()).toBe(true);
          expect(closedInMs).toBeLessThan(500);
          expect(previewMessagesAt.filter((at) => at > revokedAt)).toEqual([]);
        } finally {
          handshake.close();
          transport.close();
          raw.destroy();
        }
      }),
    ),
  30_000,
);

it.live(
  "normal close still delivers goodbye on removal/sign-out and delivers the final RPC message on clean exit",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // 1. Clean serveRpc exit delivers its last RPC message before closing.
        const cleanServer = yield* startServer({
          exitAfterOnRpc: true,
          onRpc: (_context, socket) =>
            Effect.gen(function* () {
              const writer = yield* socket.writer;
              yield* writer.write("final-rpc-message");
            }).pipe(Effect.scoped, Effect.ignore),
        });
        const cleanDevice = yield* addDevice(cleanServer.store);
        const cleanClient = yield* openSession(
          cleanServer.port,
          cleanServer.serverKey,
          cleanDevice.identity,
        );
        try {
          const lastBinary = yield* Effect.promise(() => cleanClient.raw.nextBinary(2_000));
          expect(lastBinary).toBeDefined();
          const lastRecord = yield* Effect.promise(() =>
            cleanClient.transport.receiveRecord(lastBinary!),
          );
          expect(lastRecord.kind).toBe(1);
          expect(new TextDecoder().decode(lastRecord.data)).toBe("final-rpc-message");
          yield* Effect.promise(() =>
            Promise.race([
              cleanClient.raw.closedDone,
              new Promise<void>((r) => setTimeout(r, 2_000)),
            ]),
          );
          expect(cleanClient.raw.isClosed()).toBe(true);
        } finally {
          cleanClient.handshake.close();
          cleanClient.transport.close();
          cleanClient.raw.destroy();
        }

        // 2. Normal device removal and session-mode sign-out still deliver CONTROL close goodbye.
        const loginInvalidated = yield* Deferred.make<void>();
        const login: SessionLogin = {
          session: {
            sessionId: AuthSessionId.make("sess-normal-close"),
            subject: "cloud-user:normal",
            method: "bearer-access-token",
            scopes: AuthStandardClientScopes,
          },
          invalidated: Deferred.await(loginInvalidated),
        };
        const server = yield* startServer({
          authenticateSession: () => Effect.succeed(login),
        });
        const { identity, device } = yield* addDevice(server.store);
        const devClient = yield* openSession(server.port, server.serverKey, identity);
        const sessClient = yield* openSession(server.port, server.serverKey, newIdentity(), {
          session: { url: "/ws?wsTicket=t", dpop: "p" },
        });
        try {
          yield* server.store.removeDevice(device.id);
          const devByeFrame = yield* Effect.promise(() => devClient.raw.nextBinary(2_000));
          expect(devByeFrame).toBeDefined();
          const devBye = JSON.parse(
            new TextDecoder().decode(
              (yield* Effect.promise(() => devClient.transport.receiveRecord(devByeFrame!))).data,
            ),
          );
          expect(devBye).toMatchObject({ t: "close", reason: "device-removed" });

          yield* Deferred.succeed(loginInvalidated, undefined);
          const sessByeFrame = yield* Effect.promise(() => sessClient.raw.nextBinary(2_000));
          expect(sessByeFrame).toBeDefined();
          const sessBye = JSON.parse(
            new TextDecoder().decode(
              (yield* Effect.promise(() => sessClient.transport.receiveRecord(sessByeFrame!))).data,
            ),
          );
          expect(sessBye).toMatchObject({ t: "close", reason: "session-invalid" });
        } finally {
          devClient.handshake.close();
          devClient.transport.close();
          devClient.raw.destroy();
          sessClient.handshake.close();
          sessClient.transport.close();
          sessClient.raw.destroy();
        }
      }),
    ),
  30_000,
);

// --- Part 2B: Junk M1 flood during enrollment cannot lock out the real device ---

it.live(
  "REGRESSION [P3]: a flood of >20/s junk enrollment M1s on loopback does not lock out the real device",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startServer();
        const reply = yield* server.enrollment
          .start({ mode: "typed" })
          .pipe(Effect.provideService(OwnerSession.OwnerSession, { source: "control" }));
        if (reply.mode !== "typed") return yield* Effect.die("Expected typed enrollment");

        // Flood 40 junk 54-byte M1 frames on loopback well within one second.
        yield* Effect.promise(async () => {
          const batch = Array.from({ length: 40 }, async () => {
            const raw = await openRawWs(server.port);
            raw.write(
              encodeClientFrame(
                0x02,
                true,
                concat([0x54, 0x33, 0x45, 0x32, 1, 2], primitives.randomBytes(48)),
              ),
            );
            await raw.nextFrame(300);
            raw.destroy();
          });
          await Promise.all(batch);
        });

        // The real device must still enroll immediately over loopback instead of getting 1008.
        const identity = newIdentity();
        const secret = parseEnrollmentCode(reply.typedCode);
        const psk = deriveEnrollmentPsk(primitives, secret, environmentId);
        const raw = yield* Effect.promise(() => openRawWs(server.port));
        const handshake = createNoiseHandshake(primitives, {
          role: "initiator",
          pattern: "XXpsk3",
          psk,
          identity,
          prologue: sshCodeNoisePrologue("XXpsk3", environmentId),
        });
        try {
          const m1 = concat(
            [0x54, 0x33, 0x45, 0x32, 1, 2],
            yield* Effect.promise(() => handshake.writeMessage()),
          );
          raw.write(encodeClientFrame(0x02, true, m1));
          const m2 = yield* Effect.promise(() => raw.nextBinary(2_000));
          expect(m2?.[0]).toBe(2);
          yield* Effect.promise(() => handshake.readMessage(m2!.subarray(1)));
          const m3 = concat(
            [3],
            yield* Effect.promise(() =>
              handshake.writeMessage(
                encoder.encode(
                  JSON.stringify(payload3({ enroll: { label: "Real phone", kind: "ios" } })),
                ),
              ),
            ),
          );
          raw.write(encodeClientFrame(0x02, true, m3));
          const initiated = yield* Effect.promise(() => handshake.finish());
          if (initiated.state !== "awaiting-responder") {
            return yield* Effect.die("Expected awaiting-responder");
          }
          const readyFrame = yield* Effect.promise(() => raw.nextBinary(2_000));
          expect(readyFrame).toBeDefined();
          const confirmed = yield* Effect.promise(() => initiated.confirm(readyFrame!));
          const ready = JSON.parse(new TextDecoder().decode(confirmed.firstRecord.data));
          expect(ready.t).toBe("ready");
          confirmed.result.transport.close();
        } finally {
          secret.bytes.fill(0);
          psk.fill(0);
          handshake.close();
          raw.destroy();
        }
      }),
    ),
  30_000,
);
