import { describe, expect, it, vi } from "vite-plus/test";

import { deriveEnrollmentPsk, type EnrollmentSecret } from "../enrollment.ts";
import { readyHandshake } from "../fixtures.ts";
import { nodeNoisePrimitives as primitives } from "../node.ts";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
  type NoiseTransport,
} from "../noise.ts";
import { generateKeyPair, type NoisePrimitives } from "../primitives.ts";
import { DEFLATE, FIN, Kind, TEXT } from "../stream-protocol.ts";
import type { StreamClock } from "../streams.ts";
import {
  resolveOwnerE2eRoute,
  startE2eClient,
  type E2eClientEvent,
  type E2eClientOptions,
  type E2eWireSocket,
} from "./socket.ts";
import { ClientTrustError, createClientTrustStore, type ClientTrustStorage } from "./trustStore.ts";

const environmentId = "fixture-env";
const wall = "2026-01-01T00:00:00.000Z";
const deviceId = "fixture-device";
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const ready = { t: "ready", v: 1, vmax: 1, deviceId, require: true, mixed: false };
const secret = (kind: "token" | "code"): EnrollmentSecret =>
  kind === "token"
    ? { kind, bytes: new Uint8Array(16).fill(5) }
    : { kind, bytes: new Uint8Array(10).fill(7) };
const clientMetadata = { surface: "web", appVersion: "test", platformOnly: "fixture" };
const typed = {
  secret: { kind: "code", bytes: new Uint8Array(10).fill(7) },
  label: "fixture",
  kind: "web",
  expiresAt: 600_000,
} as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function queue<T>() {
  const entries: T[] = [];
  const waiters: Array<(value: T) => void> = [];
  return {
    entries,
    push(value: T) {
      const resolve = waiters.shift();
      if (resolve) resolve(value);
      else entries.push(value);
    },
    next() {
      if (entries.length) return Promise.resolve(entries.shift()!);
      return new Promise<T>((resolve) => waiters.push(resolve));
    },
  };
}

function testClock() {
  let now = 0;
  const tasks = new Set<{ at: number; run: () => void }>();
  const clock: StreamClock = {
    now: () => now,
    schedule(delay, run) {
      const task = { at: now + delay, run };
      tasks.add(task);
      return () => {
        tasks.delete(task);
      };
    },
  };
  return {
    clock,
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const next = [...tasks].sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > target) break;
        tasks.delete(next);
        now = next.at;
        next.run();
      }
      now = target;
    },
  };
}

function fakeSocket(url: string) {
  const packets = queue<Uint8Array>();
  const writes: Uint8Array[] = [];
  let listeners: Parameters<E2eWireSocket["listen"]>[0] | undefined;
  const close = vi.fn();
  const bufferedAmount = vi.fn(() => undefined);
  const wire: E2eWireSocket = {
    listen(events) {
      listeners = events;
      return () => {
        listeners = undefined;
      };
    },
    send(bytes) {
      writes.push(bytes);
      packets.push(bytes);
    },
    close,
  };
  Object.defineProperty(wire, "bufferedAmount", { get: bufferedAmount });
  return {
    url,
    wire,
    writes,
    packets,
    close,
    bufferedAmount,
    open: () => listeners?.open(),
    deliver: (bytes: Uint8Array | string) => listeners?.message(bytes),
    outerFail: (_statusOrCode?: number) => listeners?.error(),
    outerClose: (_code?: number) => listeners?.close(),
  };
}

function fixture() {
  const { publicKey, privateKey } = generateKeyPair(primitives);
  const mac = new NoiseIdentity(primitives, privateKey);
  privateKey.fill(0);
  const timers = testClock();
  const items = new Map<string, string | Uint8Array>();
  const transact: ClientTrustStorage["transact"] = async (_keys, _mode, f) =>
    f({
      get: (key) => items.get(key),
      set: (key, value) => {
        items.set(key, typeof value === "string" ? value : value.slice());
      },
      delete: (key) => {
        items.delete(key);
      },
    });
  let change: (() => void) | undefined;
  const trust = createClientTrustStore({
    keyFormat: "bytes",
    transact,
    announcePinChange: () => {},
    watchPin: (_id, listener) => {
      change = listener;
      return () => {
        change = undefined;
      };
    },
  });
  const pin = { v: 1 as const, publicKey, enrolledAt: wall, deviceId };
  const sockets = queue<ReturnType<typeof fakeSocket>>();
  const events = queue<E2eClientEvent>();
  const retries = queue<string>();
  const capture = vi.fn(events.push);
  const activity = vi.fn();
  const removePin = vi.spyOn(trust, "removePin");
  const openSocket = vi.fn((url: string) => {
    const socket = fakeSocket(url);
    sockets.push(socket);
    return socket.wire;
  });
  const transports: NoiseTransport[] = [];
  let client: ReturnType<typeof startE2eClient> | undefined;

  return {
    mac,
    publicKey,
    trust,
    pin,
    sockets,
    events,
    retries,
    capture,
    activity,
    openSocket,
    removePin,
    invalidate: () => change?.(),
    ...timers,
    async seed() {
      const staged = await trust.prepareEnrollment(environmentId, () =>
        generateKeyPair(primitives),
      );
      await staged.commit(pin);
      staged.key.privateKey.fill(0);
    },
    start(overrides: Partial<E2eClientOptions> = {}) {
      client = startE2eClient({
        address: "https://test.invalid/legacy?discard=one#ignore",
        environmentId,
        primitives,
        trust,
        clock: timers.clock,
        enrolledAt: () => wall,
        openSocket,
        orchestrationProtocol: 7,
        client: clientMetadata,
        onEvent: capture,
        onActivity: activity,
        onRetry: ({ reason, interference }) =>
          retries.push(interference ? `${reason}:interference` : reason),
        retryDelay: () => undefined,
        ...overrides,
      });
      return client;
    },
    async server({
      socket,
      enrollment,
      identity = mac,
      afterM2,
    }: {
      socket: ReturnType<typeof fakeSocket>;
      enrollment?: EnrollmentSecret;
      identity?: NoiseIdentity;
      afterM2?: () => Promise<void> | void;
    }) {
      const psk = enrollment
        ? deriveEnrollmentPsk(primitives, enrollment, environmentId)
        : undefined;
      const mode = psk ? { pattern: "XXpsk3" as const, psk } : { pattern: "XX" as const };
      const hs = createNoiseHandshake(primitives, {
        identity,
        role: "responder",
        prologue: sshCodeNoisePrologue(mode.pattern, environmentId),
        ...mode,
      });
      psk?.fill(0);
      socket.open();
      const first = await socket.packets.next();
      expect([...first.subarray(0, 6)]).toEqual([84, 51, 69, 50, 1, enrollment ? 2 : 1]);
      expect(first.length).toBe(enrollment ? 54 : 38);
      expect((await hs.readMessage(first.subarray(6))).length).toBe(0);
      const body = await hs.writeMessage(encode('{"v":1,"vmax":1}'));
      const packet = new Uint8Array(body.length + 1);
      packet[0] = 2;
      packet.set(body, 1);
      socket.deliver(packet);
      if (afterM2) {
        await afterM2();
        hs.close();
        return undefined;
      }
      const third = await socket.packets.next();
      expect(third[0]).toBe(3);
      const payload: unknown = JSON.parse(decode(await hs.readMessage(third.subarray(1))));
      // `vmax` is the newest version this client could run here: 2 on a reconnect, and 1 for
      // enrollment, which has no newer one. This Mac runs only version 1.
      expect(payload).toEqual({
        v: 1,
        vmax: enrollment ? 1 : 2,
        op: 7,
        client: { surface: "web", appVersion: "test" },
        ...(enrollment
          ? { enroll: { label: "fixture", kind: enrollment.kind === "token" ? "ios" : "web" } }
          : {}),
      });
      const { transport, remoteStaticKey } = await readyHandshake(hs);
      transports.push(transport);
      return { transport, remoteStaticKey };
    },
    cleanup() {
      client?.close();
      mac.close();
      for (const transport of transports) transport.close();
      for (const value of items.values()) if (value instanceof Uint8Array) value.fill(0);
    },
  };
}

async function sendControl(
  socket: ReturnType<typeof fakeSocket>,
  transport: NoiseTransport,
  data: object,
) {
  socket.deliver(
    await transport.sendRecord({
      kind: Kind.CONTROL,
      flags: FIN,
      streamId: 0,
      data: encode(JSON.stringify(data)),
    }),
  );
}

async function readControl(socket: ReturnType<typeof fakeSocket>, transport: NoiseTransport) {
  const frame = await transport.receiveRecord(await socket.packets.next());
  expect(frame.kind).toBe(Kind.CONTROL);
  return JSON.parse(decode(frame.data)) as unknown;
}

describe("E8 client state machine", () => {
  it.each([
    "http://localhost",
    "http://view.dev.localhost.:8800",
    "http://127.45.20.1",
    "http://[::1]",
  ])("hands loopback back to the caller (%s)", async (address) => {
    const f = fixture();
    try {
      await expect(f.start({ address }).done).resolves.toEqual({ state: "loopback" });
      expect(f.openSocket).not.toHaveBeenCalled();
    } finally {
      f.cleanup();
    }
  });

  it.each([
    ["http://192.168.0.1:1234/path?discard=yes", "ws://192.168.0.1:1234/api/e2e/ws"],
    ["https://one.tailnet.ts.net/", "wss://one.tailnet.ts.net/api/e2e/ws"],
    ["http://100.72.3.4:9000", "ws://100.72.3.4:9000/api/e2e/ws"],
    ["https://localhost.example", "wss://localhost.example/api/e2e/ws"],
  ])("requires the dedicated encrypted endpoint on %s", (address, url) => {
    expect(resolveOwnerE2eRoute(address)).toEqual({ kind: "encrypted", url });
  });

  it("blocks unpinned callers without a code and blocks insecure contexts before opening", async () => {
    const f = fixture();
    try {
      await expect(f.start().done).resolves.toEqual({
        state: "blocked",
        reason: "enrollment-required",
      });
      await expect(f.start({ primitives: undefined }).done).resolves.toEqual({
        state: "blocked",
        reason: "insecure-context",
      });
      expect(f.openSocket).not.toHaveBeenCalled();
    } finally {
      f.cleanup();
    }
  });

  it("retries a transient protected-store failure and blocks on corrupt stored data", async () => {
    const f = fixture();
    try {
      await f.seed();
      const readPin = vi
        .fn(f.trust.readPin)
        .mockRejectedValueOnce(new ClientTrustError("unavailable"));
      const retrying = f.start({ trust: { ...f.trust, readPin }, retryDelay: () => 1 });
      expect(await f.retries.next()).toBe("store-unavailable");
      expect(f.openSocket).not.toHaveBeenCalled();
      f.advance(1);
      await f.sockets.next();
      retrying.close();
      await expect(retrying.done).resolves.toEqual({ state: "stopped" });
      expect(readPin).toHaveBeenCalledTimes(2);

      f.openSocket.mockClear();
      const corrupt = f.start({
        trust: {
          ...f.trust,
          readDeviceKey: async () => {
            throw new ClientTrustError("corrupt");
          },
        },
      });
      await expect(corrupt.done).resolves.toEqual({ state: "blocked", reason: "store-corrupt" });
      expect(f.openSocket).not.toHaveBeenCalled();
    } finally {
      f.cleanup();
    }
  });

  it("sends only the upgrade when an old server refuses an unpinned enrollment", async () => {
    const f = fixture();
    try {
      const connection = f.start({ enrollment: typed });
      const socket = await f.sockets.next();
      expect(socket.url).toBe("wss://test.invalid/api/e2e/ws");
      socket.outerFail(404);
      await expect(connection.done).resolves.toMatchObject({ state: "transient" });
      expect(socket.writes).toHaveLength(0);
      expect(f.openSocket).toHaveBeenCalledOnce();
      await expect(f.trust.readPin(environmentId)).resolves.toBeUndefined();
    } finally {
      f.cleanup();
    }
  });

  it.each([false, true])(
    "classifies unexpected frames before message 1 as unreachable (open: %s)",
    async (opened) => {
      const f = fixture();
      try {
        await f.seed();
        const conn = f.start();
        const socket = await f.sockets.next();
        if (opened) socket.open();
        socket.deliver(Uint8Array.of(2));
        await expect(conn.done).resolves.toEqual({ state: "transient", reason: "unreachable" });
        expect(socket.writes).toHaveLength(0);
      } finally {
        f.cleanup();
      }
    },
  );

  it("blocks an oversized local message 3 without sending it or retrying", async () => {
    const f = fixture();
    const retryDelay = vi.fn(() => 1);
    try {
      await f.seed();
      const conn = f.start({
        client: { surface: "web", appVersion: "x".repeat(4096) },
        retryDelay,
      });
      const socket = await f.sockets.next();
      await f.server({
        socket,
        afterM2: async () => {
          await expect(conn.done).resolves.toEqual({
            state: "blocked",
            reason: "client-metadata-invalid",
          });
        },
      });
      expect(socket.writes).toHaveLength(1);
      expect(retryDelay).not.toHaveBeenCalled();
    } finally {
      f.cleanup();
    }
  });

  it.each([undefined, "qr"])(
    "hard stops on static key mismatch before message 3 (%s)",
    async (mode) => {
      const f = fixture();
      const rogueKey = generateKeyPair(primitives);
      const rogue = new NoiseIdentity(primitives, rogueKey.privateKey);
      rogueKey.privateKey.fill(0);
      try {
        await f.seed();
        const qr = {
          secret: { kind: "token", bytes: new Uint8Array(16).fill(5) },
          expectedRemoteStaticKey: f.publicKey,
          kind: "ios",
          label: "fixture",
          expiresAt: 10_000,
        } as const;
        const connection = f.start(mode ? { enrollment: qr } : {});
        const socket = await f.sockets.next();
        await f.server({
          socket,
          identity: rogue,
          ...(mode ? { enrollment: qr.secret } : {}),
          afterM2: async () => {
            await expect(connection.done).resolves.toEqual({
              state: "blocked",
              reason: "identity-changed",
            });
          },
        });
        expect(socket.writes).toHaveLength(1);
        expect(f.capture).not.toHaveBeenCalled();
        expect((await f.trust.readPin(environmentId))?.deviceId).toBe(deviceId);
      } finally {
        f.cleanup();
        rogue.close();
      }
    },
  );

  it.each(["code", "token"] as const)(
    "waits for ready and the committed pin before letting %s enrollment write",
    async (kind) => {
      const f = fixture();
      const writeBegan = deferred<void>();
      const allowWrite = deferred<void>();
      const prepare = f.trust.prepareEnrollment;
      const trust = {
        ...f.trust,
        async prepareEnrollment(...args: Parameters<typeof prepare>) {
          const staged = await prepare(...args);
          return {
            ...staged,
            async commit(pin: typeof f.pin) {
              writeBegan.resolve();
              await allowWrite.promise;
              await staged.commit(pin);
            },
          };
        },
      };
      try {
        const enrollment =
          kind === "code"
            ? typed
            : ({
                ...typed,
                kind: "ios",
                secret: { kind: "token", bytes: new Uint8Array(16).fill(5) },
                expectedRemoteStaticKey: f.publicKey,
              } as const);
        const conn = f.start({ trust, enrollment });
        const socket = await f.sockets.next();
        const server = (await f.server({ socket, enrollment: secret(kind) }))!;
        expect(socket.writes).toHaveLength(2);
        expect(f.capture).not.toHaveBeenCalled();
        await expect(trust.readPin(environmentId)).resolves.toBeUndefined();
        expect(
          socket.writes.some((bytes) =>
            Buffer.from(bytes).includes(Buffer.from(enrollment.secret.bytes)),
          ),
        ).toBe(false);
        await sendControl(socket, server.transport, ready);
        await writeBegan.promise;
        expect(socket.writes).toHaveLength(2);
        expect(f.capture).not.toHaveBeenCalled();
        await expect(trust.readPin(environmentId)).resolves.toBeUndefined();
        allowWrite.resolve();
        expect(await readControl(socket, server.transport)).toEqual({ t: "pinned", deviceId });
        const opened = await f.events.next();
        expect(opened.type).toBe("open");
        expect((await trust.readPin(environmentId))?.deviceId).toBe(deviceId);
        expect(socket.writes).toHaveLength(3);
        conn.close();
        await expect(conn.done).resolves.toEqual({ state: "stopped" });
      } finally {
        f.cleanup();
      }
    },
  );

  it("retries a lost ready with the same enrollment secret and device identity", async () => {
    const f = fixture();
    const entries = new Set<string>();
    try {
      const conn = f.start({ enrollment: typed, retryDelay: () => 10 });
      const enroll = async () => {
        const socket = await f.sockets.next();
        const server = (await f.server({ socket, enrollment: typed.secret }))!;
        entries.add(Buffer.from(server.remoteStaticKey).toString("hex"));
        return { socket, ...server };
      };
      const original = await enroll();
      await original.transport.sendRecord({
        kind: Kind.CONTROL,
        flags: FIN,
        streamId: 0,
        data: encode(JSON.stringify(ready)),
      });
      f.advance(10_000);
      expect(await f.retries.next()).toBe("ready");
      expect(original.socket.close).toHaveBeenCalledOnce();
      await expect(f.trust.readPin(environmentId)).resolves.toBeUndefined();
      f.advance(10);
      const retry = await enroll();
      expect(entries.size).toBe(1);
      await sendControl(retry.socket, retry.transport, ready);
      expect(await readControl(retry.socket, retry.transport)).toEqual({ t: "pinned", deviceId });
      expect((await f.events.next()).type).toBe("open");
      conn.close();
      await conn.done;
    } finally {
      f.cleanup();
    }
  });

  it("expires a lost-ready enrollment at the original deadline", async () => {
    const f = fixture();
    try {
      const conn = f.start({ enrollment: { ...typed, expiresAt: 10_005 }, retryDelay: () => 100 });
      const socket = await f.sockets.next();
      await f.server({ socket, enrollment: typed.secret });
      f.advance(10_000);
      expect(await f.retries.next()).toBe("ready");
      f.advance(5);
      await expect(conn.done).resolves.toEqual({ state: "blocked", reason: "enrollment-expired" });
      expect(f.openSocket).toHaveBeenCalledOnce();
      await expect(f.trust.readPin(environmentId)).resolves.toBeUndefined();
    } finally {
      f.cleanup();
    }
  });

  it.each([false, true])(
    "rejects the first non-ready frame without pinning (authenticated: %s)",
    async (verified) => {
      const f = fixture();
      try {
        const conn = f.start({ enrollment: typed });
        const socket = await f.sockets.next();
        const server = (await f.server({ socket, enrollment: typed.secret }))!;
        const packet = await server.transport.sendRecord({
          kind: Kind.RPC,
          flags: TEXT | FIN,
          streamId: 0,
          data: encode("fixture"),
        });
        if (!verified) packet[0] = packet[0]! ^ 1;
        socket.deliver(packet);
        await expect(conn.done).resolves.toEqual({ state: "transient", reason: "ready" });
        await expect(f.trust.readPin(environmentId)).resolves.toBeUndefined();
        expect(f.capture).not.toHaveBeenCalled();
        expect(socket.writes).toHaveLength(2);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each([401, 404, 426, 1006, 4001])(
    "outer failure %s never removes stored trust",
    async (code) => {
      const f = fixture();
      try {
        await f.seed();
        const conn = f.start();
        const socket = await f.sockets.next();
        if (code < 1000) socket.outerFail(code);
        else socket.outerClose(code);
        await expect(conn.done).resolves.toMatchObject({ state: "transient" });
        expect(f.removePin).not.toHaveBeenCalled();
        expect((await f.trust.readPin(environmentId))?.deviceId).toBe(deviceId);
      } finally {
        f.cleanup();
      }
    },
  );

  it.each([
    "device-unknown",
    "device-removed",
    "protocol-incompatible",
    "web-origin-not-allowed",
    "shutdown",
    "server-error",
  ] as const)("handles authenticated %s before open without sending pinned", async (reason) => {
    const f = fixture();
    try {
      await f.seed();
      const conn = f.start();
      const socket = await f.sockets.next();
      const server = (await f.server({ socket }))!;
      await sendControl(socket, server.transport, {
        t: "close",
        reason,
        message: "fixture detail",
      });
      await expect(conn.done).resolves.toMatchObject({
        state: reason === "shutdown" || reason === "server-error" ? "transient" : "blocked",
        reason,
        ...(reason === "protocol-incompatible" ? { message: "fixture detail" } : {}),
      });
      expect(f.capture).not.toHaveBeenCalled();
      expect(socket.writes).toHaveLength(2);
      expect((await f.trust.readPin(environmentId))?.deviceId).toBe(
        reason === "device-removed" ? undefined : deviceId,
      );
      expect(f.removePin).toHaveBeenCalledTimes(reason === "device-removed" ? 1 : 0);
    } finally {
      f.cleanup();
    }
  });

  it("closes its socket when another tab invalidates this environment", async () => {
    const f = fixture();
    try {
      await f.seed();
      const conn = f.start();
      const socket = await f.sockets.next();
      const server = (await f.server({ socket }))!;
      await sendControl(socket, server.transport, ready);
      await readControl(socket, server.transport);
      expect((await f.events.next()).type).toBe("open");
      f.invalidate();
      await expect(conn.done).resolves.toEqual({ state: "transient", reason: "trust-changed" });
      expect(socket.close).toHaveBeenCalledOnce();
    } finally {
      f.cleanup();
    }
  });

  it("uses E3 window credits without consulting bufferedAmount and surfaces authenticated controls", async () => {
    const f = fixture();
    try {
      await f.seed();
      const conn = f.start();
      const socket = await f.sockets.next();
      const server = (await f.server({ socket }))!;
      await sendControl(socket, server.transport, ready);
      expect(await readControl(socket, server.transport)).toEqual({ t: "pinned", deviceId });
      const opened = await f.events.next();
      if (opened.type !== "open") throw new Error("Fixture did not open");
      const payload = new Uint8Array(150_000).fill(17);
      let written = false;
      const wrote = opened.session.writeRpc(payload).then(() => {
        written = true;
      });
      let seen = 0;
      let credited = 0;
      for (let i = 0; i < 7; i++) {
        const record = await socket.packets.next();
        const frame = await server.transport.receiveRecord(record);
        expect(frame.kind).toBe(Kind.RPC);
        expect(frame.flags & DEFLATE).toBe(0);
        seen += frame.data.length;
        credited += record.length;
      }
      expect(written).toBe(false);
      expect(socket.packets.entries).toHaveLength(0);
      const credit = new Uint8Array(4);
      new DataView(credit.buffer).setUint32(0, credited);
      socket.deliver(
        await server.transport.sendRecord({
          kind: Kind.CREDIT,
          flags: 0,
          streamId: 0,
          data: credit,
        }),
      );
      while (seen < payload.length) {
        const frame = await server.transport.receiveRecord(await socket.packets.next());
        seen += frame.data.length;
      }
      await wrote;
      expect(socket.bufferedAmount).not.toHaveBeenCalled();

      const requested = opened.session.openStream(
        { m: "GET", p: "/fixture", h: [], ws: false },
        { fin: true },
      );
      const head = await server.transport.receiveRecord(await socket.packets.next());
      expect(head.kind).toBe(Kind.REQ_HEAD);
      expect(head.streamId).toBe((await requested).id);

      await sendControl(socket, server.transport, {
        t: "devices-changed",
        change: "added",
        label: "fixture",
        at: wall,
      });
      expect(await f.events.next()).toEqual({
        type: "devices-changed",
        change: "added",
        label: "fixture",
        at: wall,
      });
      await sendControl(socket, server.transport, { t: "require-changed", require: false });
      expect(await f.events.next()).toEqual({ type: "require-changed", require: false });
      expect(socket.writes.length).toBeGreaterThan(3);
      conn.close();
      await conn.done;
    } finally {
      f.cleanup();
    }
  });

  it("treats transport DEFLATE as record-layer input and delivers RPC text", async () => {
    const f = fixture();
    const rpc = "fixture".repeat(150);
    const inflateRpc = vi.fn(() => encode(rpc));
    try {
      await f.seed();
      const conn = f.start({ inflateRpc });
      const socket = await f.sockets.next();
      const server = (await f.server({ socket }))!;
      await sendControl(socket, server.transport, ready);
      await readControl(socket, server.transport);
      await f.events.next();
      socket.deliver(
        await server.transport.sendRecord({
          kind: Kind.RPC,
          flags: FIN | TEXT | DEFLATE,
          streamId: 0,
          data: Uint8Array.of(42),
        }),
      );
      expect(await f.events.next()).toEqual({ type: "rpc", message: rpc });
      expect(inflateRpc).toHaveBeenCalledOnce();
      conn.close();
      await conn.done;
    } finally {
      f.cleanup();
    }
  });

  it("feeds the watchdog on ciphertext receipt while asynchronous decryption is blocked", async () => {
    const f = fixture();
    const entered = deferred<void>();
    const unblock = deferred<void>();
    let pause = false;
    const slow: NoisePrimitives = {
      ...primitives,
      importAeadKey: async (key) => {
        const handle = await primitives.importAeadKey(key);
        return {
          ...handle,
          async open(nonce, aad, contents) {
            if (pause) {
              entered.resolve();
              await unblock.promise;
            }
            return handle.open(nonce, aad, contents);
          },
        };
      },
    };
    try {
      await f.seed();
      const conn = f.start({ primitives: slow });
      const socket = await f.sockets.next();
      const server = (await f.server({ socket }))!;
      await sendControl(socket, server.transport, ready);
      await readControl(socket, server.transport);
      await f.events.next();
      f.activity.mockClear();
      pause = true;
      socket.deliver(
        await server.transport.sendRecord({
          kind: Kind.RPC,
          flags: TEXT | FIN,
          streamId: 0,
          data: encode("pong"),
        }),
      );
      await entered.promise;
      expect(f.activity).toHaveBeenCalledOnce();
      expect(f.events.entries).toHaveLength(0);
      unblock.resolve();
      expect(await f.events.next()).toEqual({ type: "rpc", message: "pong" });
      conn.close();
      await conn.done;
    } finally {
      unblock.resolve();
      f.cleanup();
    }
  });

  it("reports interference after three failed second messages without making it a trust decision", async () => {
    const f = fixture();
    try {
      await f.seed();
      const conn = f.start({ retryDelay: () => 1 });
      for (let i = 0; i < 3; i++) {
        const socket = await f.sockets.next();
        socket.open();
        await socket.packets.next();
        socket.deliver("fake");
        expect(await f.retries.next()).toBe(i === 2 ? "message-2:interference" : "message-2");
        f.advance(1);
      }
      expect(f.removePin).not.toHaveBeenCalled();
      conn.close();
      await conn.done;
    } finally {
      f.cleanup();
    }
  });
});
