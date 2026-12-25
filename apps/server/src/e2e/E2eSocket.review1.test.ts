// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Raw TCP WebSocket framing to exercise wire-level edge cases against the real Node server.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
} from "@t3tools/shared/e2e/noise";
import { createStreamSession, type ControlMessage } from "@t3tools/shared/e2e/streams";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpRouter, HttpServer } from "effect/http";

import * as OutsideAgents from "../auth/OutsideAgents.ts";
import * as OwnerSession from "../auth/OwnerSession.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import * as Config from "../config.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentTokenCost from "../provider/AgentTokenCost.ts";
import * as ProviderMaintenanceRunner from "../provider/providerMaintenanceRunner.ts";
import * as ThreadUsageService from "../usage/ThreadUsageService.ts";
import { mainSocketOptions } from "../wsImmediateCompression.ts";
import * as Devices from "./E2eDeviceStore.ts";
import * as Enrollment from "./E2eEnrollment.ts";
import {
  E2E_SOCKET_PATH,
  E2eChannelGrants,
  HalfOpenTables,
  serveE2eSocket,
  type ChannelGrant,
  type ChannelOpen,
} from "./E2eSocket.ts";
import * as E2eSocketRoute from "./E2eSocketRoute.ts";

const primitives = nodeNoisePrimitives;
const environmentId = EnvironmentId.make("e2e-socket-review-1");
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

/** Minimal raw TCP WebSocket client supporting custom framing, pings, and pipelined upgrade heads. */
const openRawWs = async (port: number, pipelinedHead?: Buffer) => {
  const socket = NodeNet.connect(port, "127.0.0.1");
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
    // Expected when server destroys TCP socket.
  });

  const reqBytes = Buffer.from(upgradeHttpRequest(), "latin1");
  socket.write(pipelinedHead ? Buffer.concat([reqBytes, pipelinedHead]) : reqBytes);
  const head = await upgradeDone;
  if (!head.startsWith("HTTP/1.1 101 ")) {
    socket.destroy();
    throw new Error(`Upgrade failed: ${head.split("\r\n")[0]}`);
  }

  const nextFrame = async (ms = 3_000): Promise<RawWsFrame | undefined> => {
    const deadline = performance.now() + ms;
    while (frames.length === 0 && !closed) {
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

const startServer = (
  options: {
    readonly grants?: E2eChannelGrants["Service"];
    readonly outsideAgents?: OutsideAgents.OutsideAgents["Service"];
  } = {},
) =>
  Effect.gen(function* () {
    const probe = { rpcSessions: 0 };
    const tables = new HalfOpenTables();
    const route = HttpRouter.add(
      "GET",
      E2E_SOCKET_PATH,
      serveE2eSocket({
        tables,
        serveRpc: () =>
          Effect.gen(function* () {
            probe.rpcSessions++;
            return yield* Effect.never;
          }),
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
        Layer.provide(
          options.outsideAgents
            ? Layer.succeed(OutsideAgents.OutsideAgents, options.outsideAgents)
            : Layer.empty,
        ),
        Layer.provideMerge(
          NodeHttpServer.layer(() => NodeHttp.createServer(), {
            port: 0,
            host: "127.0.0.1",
            websocket: mainSocketOptions,
          }),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            Config.layerTest(process.cwd(), { prefix: "t3-e2e-review1-" }).pipe(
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
      { label: "Review phone", kind: "ios", enrolledVia: "key" },
      { hasLiveGrant: () => false },
    );
    return { identity, device };
  });

// --- Regression 1: RFC 6455 fragmented M1 falsely rejected with 1002 ---------

it.live(
  "REGRESSION [Finding 2]: accepts a valid RFC 6455 fragmented M1 frame instead of closing 1002",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startServer();
        const { identity, device } = yield* addDevice(server.store);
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
          // Split M1 into two valid RFC 6455 fragments (20 B + 18 B).
          raw.write(encodeClientFrame(0x02, false, m1.subarray(0, 20)));
          raw.write(encodeClientFrame(0x00, true, m1.subarray(20)));
          const m2 = yield* Effect.promise(() => raw.nextBinary());
          expect(m2?.[0]).toBe(2);
          yield* Effect.promise(() => handshake.readMessage(m2!.subarray(1)));
          const m3 = concat(
            [3],
            yield* Effect.promise(() =>
              handshake.writeMessage(encoder.encode(JSON.stringify(payload3()))),
            ),
          );
          raw.write(encodeClientFrame(0x02, true, m3));
          const finished = yield* Effect.promise(() => handshake.finish());
          if (finished.state !== "ready") return yield* Effect.die("Expected ready");
          try {
            // Expect encrypted CONTROL ready (not a 1002 close frame).
            const first = yield* Effect.promise(() => raw.nextFrame(2_000));
            expect(first?.opcode).toBe(0x02);
            const record = yield* Effect.promise(() =>
              finished.result.transport.receiveRecord(first!.payload),
            );
            const msg = JSON.parse(new TextDecoder().decode(record.data)) as ControlMessage;
            expect(msg).toMatchObject({ t: "ready", deviceId: device.id });
          } finally {
            finished.result.transport.close();
          }
        } finally {
          handshake.close();
          raw.destroy();
        }
      }),
    ),
);

// --- Regression 2: WebSocket PING during handshake falsely rejected 1002 -----

it.live(
  "REGRESSION [Finding 2]: tolerates an RFC 6455 WebSocket ping frame during the handshake",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startServer();
        const { identity, device } = yield* addDevice(server.store);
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
          raw.write(encodeClientFrame(0x02, true, m1));
          const m2 = yield* Effect.promise(() => raw.nextBinary());
          expect(m2?.[0]).toBe(2);
          yield* Effect.promise(() => handshake.readMessage(m2!.subarray(1)));
          // Send a single valid 4-byte WebSocket ping frame before M3.
          raw.write(encodeClientFrame(0x09, true, encoder.encode("ping")));
          const pong = yield* Effect.promise(() => raw.nextFrame(2_000));
          expect(pong?.opcode).toBe(0x0a);
          const m3 = concat(
            [3],
            yield* Effect.promise(() =>
              handshake.writeMessage(encoder.encode(JSON.stringify(payload3()))),
            ),
          );
          raw.write(encodeClientFrame(0x02, true, m3));
          const finished = yield* Effect.promise(() => handshake.finish());
          if (finished.state !== "ready") return yield* Effect.die("Expected ready");
          try {
            const first = yield* Effect.promise(() => raw.nextFrame(2_000));
            expect(first?.opcode).toBe(0x02);
            const record = yield* Effect.promise(() =>
              finished.result.transport.receiveRecord(first!.payload),
            );
            const msg = JSON.parse(new TextDecoder().decode(record.data)) as ControlMessage;
            expect(msg).toMatchObject({ t: "ready", deviceId: device.id });
          } finally {
            finished.result.transport.close();
          }
        } finally {
          handshake.close();
          raw.destroy();
        }
      }),
    ),
);

// --- Regression 3: Repeated WS pings in OPEN exhaust WIRE_SLACK.open ---------

it.live(
  "REGRESSION [Finding 2]: does not destroy an OPEN session after cumulative WebSocket pings exceed 1 MiB",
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
          raw.write(encodeClientFrame(0x02, true, m1));
          const m2 = yield* Effect.promise(() => raw.nextBinary());
          yield* Effect.promise(() => handshake.readMessage(m2!.subarray(1)));
          const m3 = concat(
            [3],
            yield* Effect.promise(() =>
              handshake.writeMessage(encoder.encode(JSON.stringify(payload3()))),
            ),
          );
          raw.write(encodeClientFrame(0x02, true, m3));
          const finished = yield* Effect.promise(() => handshake.finish());
          if (finished.state !== "ready") return yield* Effect.die("Expected ready");
          try {
            const readyFrame = yield* Effect.promise(() => raw.nextBinary(2_000));
            expect(readyFrame).toBeDefined();
            // Send 9,000 valid 120-byte WS pings (~1.13 MiB wire bytes) in small bursts.
            const pingPayload = new Uint8Array(120).fill(0x41);
            const pingFrame = encodeClientFrame(0x09, true, pingPayload);
            let pongs = 0;
            for (let i = 0; i < 9_000; i++) {
              if (raw.isClosed()) break;
              raw.write(pingFrame);
              if (i % 100 === 99) {
                for (let j = 0; j < 100; j++) {
                  const frame = yield* Effect.promise(() => raw.nextFrame(500));
                  if (!frame || frame.opcode !== 0x0a) break;
                  pongs++;
                }
              }
            }
            expect(raw.isClosed()).toBe(false);
            expect(pongs).toBe(9_000);
          } finally {
            finished.result.transport.close();
          }
        } finally {
          handshake.close();
          raw.destroy();
        }
      }),
    ),
  30_000,
);

// --- Regression 4: Small complete frames during AUTHORIZE bypass WIRE_SLACK ---

it.live(
  "REGRESSION [Finding 1]: drops an unauthenticated socket flooding small complete frames during enroll AUTHORIZE",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startServer();
        yield* server.enrollment
          .start({ mode: "typed" })
          .pipe(Effect.provideService(OwnerSession.OwnerSession, { source: "control" }));
        const raw = yield* Effect.promise(() => openRawWs(server.port));
        const identity = newIdentity();
        // Deliberately wrong PSK so enroll M3 enters the 1 s hold in AUTHORIZE.
        const handshake = createNoiseHandshake(primitives, {
          role: "initiator",
          pattern: "XXpsk3",
          psk: new Uint8Array(32).fill(9),
          identity,
          prologue: sshCodeNoisePrologue("XXpsk3", environmentId),
          expectedRemoteStaticKey: server.serverKey,
        });
        try {
          const m1 = concat(
            [0x54, 0x33, 0x45, 0x32, 1, 2],
            yield* Effect.promise(() => handshake.writeMessage()),
          );
          raw.write(encodeClientFrame(0x02, true, m1));
          const m2 = yield* Effect.promise(() => raw.nextBinary());
          expect(m2?.[0]).toBe(2);
          yield* Effect.promise(() => handshake.readMessage(m2!.subarray(1)));
          const wrongM3 = concat(
            [3],
            yield* Effect.promise(() =>
              handshake.writeMessage(
                encoder.encode(JSON.stringify(payload3({ enroll: { label: "x", kind: "ios" } }))),
              ),
            ),
          );
          raw.write(encodeClientFrame(0x02, true, wrongM3));
          // Yield briefly so server moves to phase="authorize" and enters the 1 s wrong-M3 hold.
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 30)));
          // Nagle's algorithm off, so each frame leaves as its own small segment. With it on,
          // Linux keeps the frames in this client's kernel while message 3 is unacknowledged (the
          // server's delayed ACK takes 40 ms) and releases about 32 KiB at once: the server sees
          // one large chunk, and the count below measures this client's TCP stack.
          raw.socket.setNoDelay(true);
          // Flood up to 500 complete 200-byte binary frames (~103 KiB), one small chunk each: the
          // shape that used to be credited to the handshake's slack. Each frame gets a moment to
          // be read and answered with the drop, so `sent` counts frames the server let pass.
          const junkFrame = encodeClientFrame(0x02, true, new Uint8Array(200).fill(0x55));
          let sent = 0;
          const started = performance.now();
          for (let i = 0; i < 500; i++) {
            if (raw.isClosed()) break;
            raw.write(junkFrame);
            sent++;
            yield* Effect.promise(() =>
              Promise.race([raw.closedDone, new Promise((r) => setTimeout(r, 20))]),
            );
            // Stop well before the 1 s enroll hold finishes so we test budget enforcement, not the hold expiry.
            if (performance.now() - started > 600) break;
          }
          // Server should have dropped the socket after a tiny fraction of 500 frames (budget is 256 B!).
          expect(raw.isClosed()).toBe(true);
          expect(sent).toBeLessThan(10);
        } finally {
          handshake.close();
          raw.destroy();
        }
      }),
    ),
);

// --- Regression 5: Early frame arriving between line 698 and ready send still starts serveRpc ---

it.live(
  "REGRESSION [Finding 3]: an early frame arriving while ready is being prepared never starts serveRpc",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const reached = yield* Deferred.make<void>();
        const outsideAgents = {
          enabled: Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.as(false),
          ),
        } as unknown as OutsideAgents.OutsideAgents["Service"];
        const server = yield* startServer({ outsideAgents });
        const { identity, device } = yield* addDevice(server.store);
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
          raw.write(encodeClientFrame(0x02, true, m1));
          const m2 = yield* Effect.promise(() => raw.nextBinary());
          yield* Effect.promise(() => handshake.readMessage(m2!.subarray(1)));
          const m3 = concat(
            [3],
            yield* Effect.promise(() =>
              handshake.writeMessage(encoder.encode(JSON.stringify(payload3()))),
            ),
          );
          raw.write(encodeClientFrame(0x02, true, m3));
          const finished = yield* Effect.promise(() => handshake.finish());
          if (finished.state !== "ready") return yield* Effect.die("Expected ready");
          try {
            // Wait until server passed line 628 and is awaiting outsideAgents.enabled (line 708), before `ready` is sent.
            yield* Deferred.await(reached);
            // Send an early `pinned` record BEFORE `ready`!
            const earlyPinned = yield* Effect.promise(() =>
              finished.result.transport.sendRecord({
                kind: 2,
                flags: 1,
                streamId: 0,
                data: encoder.encode(JSON.stringify({ t: "pinned", deviceId: device.id })),
              }),
            );
            raw.write(encodeClientFrame(0x02, true, earlyPinned));
            // Give `deliver` a tick to receive it and call closeSocket(1002), then release `outsideAgents.enabled`.
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 50)));
            yield* Deferred.succeed(gate, undefined);
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 100)));
            expect(server.probe.rpcSessions).toBe(0);
          } finally {
            finished.result.transport.close();
          }
        } finally {
          handshake.close();
          raw.destroy();
        }
      }),
    ),
);

// --- Regression 7: Channel grant revocation sends device-removed instead of grant-expired ---

it.live(
  "REGRESSION [Finding 5]: revoking a channel grant (channel-end / expiry) closes with grant-expired, not device-removed",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const grantKey = newIdentity();
        const revoked = yield* Deferred.make<void>();
        const targetDeviceId: { id?: string } = {};
        const grants: E2eChannelGrants["Service"] = {
          has: (key) => primitives.equal(key, grantKey.publicKey()),
          open: (key) =>
            Effect.sync((): ChannelOpen => {
              if (!primitives.equal(key, grantKey.publicKey()) || !targetDeviceId.id) {
                return { kind: "refused", reason: "device-unknown" };
              }
              const grant: ChannelGrant = {
                deviceId: targetDeviceId.id,
                scopes: [AuthOrchestrationReadScope],
                channelTarget: "preview",
                revoked: Deferred.await(revoked),
                allows: () => Effect.succeed(false),
              };
              return { kind: "open", grant };
            }),
          request: () => Effect.die("unused"),
          sessionClosed: () => Effect.void,
        };
        const server = yield* startServer({ grants });
        const { device } = yield* addDevice(server.store);
        targetDeviceId.id = device.id;

        const raw = yield* Effect.promise(() => openRawWs(server.port));
        const handshake = createNoiseHandshake(primitives, {
          role: "initiator",
          pattern: "XX",
          identity: grantKey,
          prologue: sshCodeNoisePrologue("XX", environmentId),
          expectedRemoteStaticKey: server.serverKey,
        });
        try {
          const m1 = concat(
            [0x54, 0x33, 0x45, 0x32, 1, 1],
            yield* Effect.promise(() => handshake.writeMessage()),
          );
          raw.write(encodeClientFrame(0x02, true, m1));
          const m2 = yield* Effect.promise(() => raw.nextBinary());
          yield* Effect.promise(() => handshake.readMessage(m2!.subarray(1)));
          const m3 = concat(
            [3],
            yield* Effect.promise(() =>
              handshake.writeMessage(encoder.encode(JSON.stringify(payload3({ channel: true })))),
            ),
          );
          raw.write(encodeClientFrame(0x02, true, m3));
          const finished = yield* Effect.promise(() => handshake.finish());
          if (finished.state !== "ready") return yield* Effect.die("Expected ready");
          const controls: ControlMessage[] = [];
          const session = createStreamSession({
            role: "client",
            channel: true,
            transport: finished.result.transport,
            clock: {
              now: () => performance.now(),
              schedule: (delay, run) => {
                const t = setTimeout(run, delay);
                return () => clearTimeout(t);
              },
            },
            sendCiphertext: (bytes) => {
              raw.write(encodeClientFrame(0x02, true, bytes));
            },
            onEvent: (event) => {
              if (event.type === "control") controls.push(event.message);
            },
          });
          try {
            const readyFrame = yield* Effect.promise(() => raw.nextBinary(2_000));
            expect(readyFrame).toBeDefined();
            session.receiveCiphertext(readyFrame!);
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 30)));
            expect(controls[0]?.t).toBe("ready");
            // Revoke the channel grant while the device itself is still enrolled.
            yield* Deferred.succeed(revoked, undefined);
            // Channels also carry CONTROL pings (A-E15a.6): read until the close.
            for (let frame = 0; frame < 8 && !controls.some((m) => m.t === "close"); frame++) {
              const next = yield* Effect.promise(() => raw.nextBinary(2_000));
              if (next === undefined) break;
              session.receiveCiphertext(next);
              yield* Effect.promise(() => new Promise((r) => setTimeout(r, 30)));
            }
            const closeCtrl = controls.find((m) => m.t === "close");
            expect(closeCtrl?.reason).toBe("grant-expired");
          } finally {
            session.close();
          }
        } finally {
          handshake.close();
          raw.destroy();
        }
      }),
    ),
);

// --- Regression 8: Plain non-upgrade GET /api/e2e/ws returns 204 when on -----

it.live(
  "REGRESSION [Finding 7]: plain non-upgrade GET /api/e2e/ws with e2eSocket on does not answer 204",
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
        const status = yield* Effect.promise(
          () =>
            new Promise<number>((resolve, reject) => {
              const req = NodeHttp.get(
                { host: "127.0.0.1", port: address.port, path: E2E_SOCKET_PATH },
                (res) => {
                  res.resume();
                  resolve(res.statusCode ?? 0);
                },
              );
              req.on("error", reject);
            }),
        );
        expect(status).toBeGreaterThanOrEqual(400);
      }),
    ),
);

// --- Regression 9: Unbounded `events` queue when `case "request"` stalls on window ---

it.live(
  "REGRESSION [Finding 3]: enforces INNER_RPC_BACKLOG_BYTES even when a REQ_HEAD response is blocked on session credit",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Use a serveRpc that fills the initial 128 KiB server->client window on open
        // and deliberately does NOT pull from inner.socket (simulating a wedged RPC server).
        const tables = new HalfOpenTables();
        const route = HttpRouter.add(
          "GET",
          E2E_SOCKET_PATH,
          serveE2eSocket({
            tables,
            serveRpc: (_context, socket) =>
              Effect.gen(function* () {
                const writer = yield* socket.writer;
                // Write 200 KiB of RPC output to saturate the initial 128 KiB session window.
                yield* writer.write(new Uint8Array(200 * 1024).fill(0x61)).pipe(Effect.ignore);
                return yield* Effect.never;
              }),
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
              }),
            ),
            Layer.provideMerge(
              Layer.mergeAll(
                Config.layerTest(process.cwd(), { prefix: "t3-e2e-review1-q-" }).pipe(
                  Layer.provide(NodeServices.layer),
                ),
                NodeServices.layer,
                environment,
              ),
            ),
          ),
        );
        const address = Context.get(services, HttpServer.HttpServer).address;
        if (!("port" in address)) return yield* Effect.die("Expected TCP port");
        const store = Context.get(services, Devices.E2eDeviceStore);
        const serverKey = yield* store.withIdentity((id) => id.publicKey());
        const { identity } = yield* addDevice(store);

        const raw = yield* Effect.promise(() => openRawWs(address.port));
        const handshake = createNoiseHandshake(primitives, {
          role: "initiator",
          pattern: "XX",
          identity,
          prologue: sshCodeNoisePrologue("XX", environmentId),
          expectedRemoteStaticKey: serverKey,
        });
        try {
          const m1 = concat(
            [0x54, 0x33, 0x45, 0x32, 1, 1],
            yield* Effect.promise(() => handshake.writeMessage()),
          );
          raw.write(encodeClientFrame(0x02, true, m1));
          const m2 = yield* Effect.promise(() => raw.nextBinary());
          yield* Effect.promise(() => handshake.readMessage(m2!.subarray(1)));
          const m3 = concat(
            [3],
            yield* Effect.promise(() =>
              handshake.writeMessage(encoder.encode(JSON.stringify(payload3()))),
            ),
          );
          raw.write(encodeClientFrame(0x02, true, m3));
          const finished = yield* Effect.promise(() => handshake.finish());
          if (finished.state !== "ready") return yield* Effect.die("Expected ready");
          const transport = finished.result.transport;
          try {
            // Read `ready`, then wait briefly for server to fill its 128 KiB outbound window (we send NO CREDIT(0)).
            const ready = yield* Effect.promise(() => raw.nextBinary(2_000));
            expect(ready).toBeDefined();
            yield* Effect.promise(() => transport.receiveRecord(ready!));
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 100)));
            // Send REQ_HEAD on stream 1: server's event loop fiber will now block on
            // `event.stream.respond({ s: 404 }, true)` because server->client window is full!
            const reqHead = yield* Effect.promise(() =>
              transport.sendRecord({
                kind: 3,
                flags: 1,
                streamId: 1,
                data: encoder.encode(JSON.stringify({ m: "GET", p: "/x", h: [], ws: false })),
              }),
            );
            raw.write(encodeClientFrame(0x02, true, reqHead));
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 50)));
            // Now send 4,200 small RPC messages (> INNER_RPC_BACKLOG_MESSAGES = 4096) directly via transport.
            // Because the server's event loop is blocked in `case "request"`, `inner.push()` never runs,
            // yet `streams.ts` decrypts all 4,200 records into `events` (Queue.unbounded)!
            const tiny = encoder.encode('{"_tag":"Ping"}');
            for (let i = 0; i < 4_200; i++) {
              if (raw.isClosed()) break;
              const rec = yield* Effect.promise(() =>
                transport.sendRecord({ kind: 1, flags: 3, streamId: 0, data: tiny }),
              );
              raw.write(encodeClientFrame(0x02, true, rec));
            }
            // Wait up to 1 s for the server to close due to backlog cap (>4096 messages).
            const closedWithin1s = yield* Effect.promise(() =>
              Promise.race([
                raw.closedDone.then(() => true),
                new Promise<boolean>((r) => setTimeout(() => r(false), 1_000)),
              ]),
            );
            expect(closedWithin1s).toBe(true);
          } finally {
            transport.close();
          }
        } finally {
          handshake.close();
          raw.destroy();
        }
      }),
    ),
  30_000,
);
