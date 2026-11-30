import { describe, expect, it } from "vite-plus/test";

import { deriveEnrollmentPsk } from "../enrollment.ts";
import { readyHandshake } from "../fixtures.ts";
import { nodeNoisePrimitives as primitives } from "../node.ts";
import { createNoiseHandshake, NoiseIdentity, sshCodeNoisePrologue } from "../noise.ts";
import { generateKeyPair } from "../primitives.ts";
import { FIN, Kind } from "../stream-protocol.ts";
import type { StreamClock } from "../streams.ts";
import { resolveOwnerE2eRoute, startE2eClient, type E2eWireSocket } from "./socket.ts";
import {
  createClientTrustStore,
  DEVICE_KEY_ITEM,
  PIN_ITEM_PREFIX,
  type ClientTrustStorage,
} from "./trustStore.ts";

const environmentId = "fixture-env";
const wall = "2026-01-01T00:00:00.000Z";
const deviceId = "fixture-device";
const encode = (text: string) => new TextEncoder().encode(text);
const ready = { t: "ready", v: 1, vmax: 1, deviceId, require: true, mixed: false };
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

function testClock(): StreamClock {
  let now = 0;
  return {
    now: () => now,
    schedule: () => () => {},
  };
}

function fakeSocket() {
  const packets = queue<Uint8Array>();
  let listeners: Parameters<E2eWireSocket["listen"]>[0] | undefined;
  const wire: E2eWireSocket = {
    listen(events) {
      listeners = events;
      return () => {
        listeners = undefined;
      };
    },
    send(bytes) {
      packets.push(bytes);
    },
    close() {},
  };
  return {
    wire,
    packets,
    open: () => listeners?.open(),
    deliver: (bytes: Uint8Array) => listeners?.message(bytes),
    outerClose: () => listeners?.close(),
  };
}

async function runServerHandshake(
  socket: ReturnType<typeof fakeSocket>,
  mac: NoiseIdentity,
  enrollSecret?: typeof typed.secret,
) {
  const psk = enrollSecret
    ? deriveEnrollmentPsk(primitives, enrollSecret, environmentId)
    : undefined;
  const mode = psk ? { pattern: "XXpsk3" as const, psk } : { pattern: "XX" as const };
  const hs = createNoiseHandshake(primitives, {
    identity: mac,
    role: "responder",
    prologue: sshCodeNoisePrologue(mode.pattern, environmentId),
    ...mode,
  });
  psk?.fill(0);
  socket.open();
  const first = await socket.packets.next();
  await hs.readMessage(first.subarray(6));
  const body = await hs.writeMessage(encode('{"v":1,"vmax":1}'));
  const packet = new Uint8Array(body.length + 1);
  packet[0] = 2;
  packet.set(body, 1);
  socket.deliver(packet);
  const third = await socket.packets.next();
  await hs.readMessage(third.subarray(1));
  return readyHandshake(hs);
}

describe("review 1 reproductions: E8 state machine & trustStore", () => {
  it("never persists an all-zero device key when corrupt-key repair is interrupted during commit", async () => {
    const macKey = generateKeyPair(primitives);
    const mac = new NoiseIdentity(primitives, macKey.privateKey);
    macKey.privateKey.fill(0);
    const items = new Map<string, string | Uint8Array>([[DEVICE_KEY_ITEM, "broken-key"]]);
    const commitEntered = deferred<void>();
    const releaseCommit = deferred<void>();
    let transactCalls = 0;

    const transact: ClientTrustStorage["transact"] = async (_keys, _mode, operation) => {
      transactCalls++;
      // Call 1 is prepareEnrollment; call 2 is prepared.commit(pin) waiting on a Web Lock / I/O.
      if (transactCalls === 2) {
        commitEntered.resolve();
        await releaseCommit.promise;
      }
      return operation({
        get: (key) => items.get(key),
        set: (key, value) => {
          items.set(key, typeof value === "string" ? value : value.slice());
        },
        delete: (key) => {
          items.delete(key);
        },
      });
    };

    const trust = createClientTrustStore({
      keyFormat: "bytes",
      transact,
      announcePinChange: () => {},
      watchPin: () => () => {},
    });

    const sockets = queue<ReturnType<typeof fakeSocket>>();
    const conn = startE2eClient({
      address: "https://test.invalid",
      environmentId,
      primitives,
      trust,
      clock: testClock(),
      enrolledAt: () => wall,
      openSocket: () => {
        const s = fakeSocket();
        sockets.push(s);
        return s.wire;
      },
      orchestrationProtocol: 7,
      client: { surface: "web", appVersion: "test" },
      enrollment: typed,
      onEvent: () => {},
      retryDelay: () => undefined,
    });

    const socket = await sockets.next();
    const { transport } = await runServerHandshake(socket, mac, typed.secret);
    try {
      socket.deliver(
        await transport.sendRecord({
          kind: Kind.CONTROL,
          flags: FIN,
          streamId: 0,
          data: encode(JSON.stringify(ready)),
        }),
      );
      await commitEntered.promise;
      // Caller closes (or outer socket drops with retryDelay: undefined) while commit awaits its lock.
      conn.close();
      await expect(conn.done).resolves.toEqual({ state: "stopped" });
      releaseCommit.resolve();
      // Let the in-flight commit transaction settle.
      await new Promise((r) => setTimeout(r, 10));

      const storedKey = items.get(DEVICE_KEY_ITEM);
      const isAllZeroBytes =
        storedKey instanceof Uint8Array &&
        storedKey.length === 32 &&
        storedKey.every((b) => b === 0);
      expect(isAllZeroBytes).toBe(false);
      // If a pin was committed, the stored device key must be readable (not zeroed/corrupt).
      if (items.has(PIN_ITEM_PREFIX + environmentId)) {
        const key = await trust.readDeviceKey();
        expect(key).toBeDefined();
        key?.privateKey.fill(0);
      }
    } finally {
      releaseCommit.resolve();
      transport.close();
      mac.close();
    }
  });

  it("preserves blocked(device-removed) when another tab broadcasts pin removal during removePin", async () => {
    const macKey = generateKeyPair(primitives);
    const mac = new NoiseIdentity(primitives, macKey.privateKey);
    macKey.privateKey.fill(0);
    const items = new Map<string, string | Uint8Array>();
    let broadcast: (() => void) | undefined;

    const baseTrust = createClientTrustStore({
      keyFormat: "bytes",
      transact: async (_keys, _mode, operation) =>
        operation({
          get: (key) => items.get(key),
          set: (key, value) => {
            items.set(key, typeof value === "string" ? value : value.slice());
          },
          delete: (key) => {
            items.delete(key);
          },
        }),
      announcePinChange: () => {},
      watchPin: (_id, listener) => {
        broadcast = listener;
        return () => {
          broadcast = undefined;
        };
      },
    });

    const staged = await baseTrust.prepareEnrollment(environmentId, () =>
      generateKeyPair(primitives),
    );
    await staged.commit({ v: 1, publicKey: macKey.publicKey, enrolledAt: wall, deviceId });
    staged.key.privateKey.fill(0);

    const removeEntered = deferred<void>();
    const releaseRemove = deferred<void>();
    const trust = {
      ...baseTrust,
      async removePin(...args: Parameters<typeof baseTrust.removePin>) {
        removeEntered.resolve();
        await releaseRemove.promise;
        return baseTrust.removePin(...args);
      },
    };

    const sockets = queue<ReturnType<typeof fakeSocket>>();
    const opened = deferred<void>();
    const conn = startE2eClient({
      address: "https://test.invalid",
      environmentId,
      primitives,
      trust,
      clock: testClock(),
      enrolledAt: () => wall,
      openSocket: () => {
        const s = fakeSocket();
        sockets.push(s);
        return s.wire;
      },
      orchestrationProtocol: 7,
      client: { surface: "web", appVersion: "test" },
      onEvent: (event) => {
        if (event.type === "open") opened.resolve();
      },
      retryDelay: () => undefined,
    });

    const socket = await sockets.next();
    const { transport } = await runServerHandshake(socket, mac);
    try {
      socket.deliver(
        await transport.sendRecord({
          kind: Kind.CONTROL,
          flags: FIN,
          streamId: 0,
          data: encode(JSON.stringify(ready)),
        }),
      );
      await transport.receiveRecord(await socket.packets.next()); // pinned
      await opened.promise;

      // Server sends authenticated close(device-removed) to both Tab A and Tab B.
      socket.deliver(
        await transport.sendRecord({
          kind: Kind.CONTROL,
          flags: FIN,
          streamId: 0,
          data: encode(JSON.stringify({ t: "close", reason: "device-removed" })),
        }),
      );
      await removeEntered.promise;
      // Tab B finishes removePin slightly earlier and posts BroadcastChannel invalidation.
      broadcast?.();
      releaseRemove.resolve();

      await expect(conn.done).resolves.toEqual({
        state: "blocked",
        reason: "device-removed",
      });
    } finally {
      releaseRemove.resolve();
      transport.close();
      mac.close();
    }
  });

  it("does not classify malformed ..localhost hostnames as loopback", () => {
    expect(resolveOwnerE2eRoute("http://..localhost:3000").kind).toBe("encrypted");
    expect(resolveOwnerE2eRoute("http://a..localhost:3000").kind).toBe("encrypted");
  });
});
