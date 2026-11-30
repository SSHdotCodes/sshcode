import { describe, expect, it } from "vite-plus/test";

import { deriveEnrollmentPsk } from "../enrollment.ts";
import { readyHandshake } from "../fixtures.ts";
import { nodeNoisePrimitives as primitives } from "../node.ts";
import { createNoiseHandshake, NoiseIdentity, sshCodeNoisePrologue } from "../noise.ts";
import { generateKeyPair } from "../primitives.ts";
import { FIN, Kind } from "../stream-protocol.ts";
import { startE2eClient, type E2eWireSocket } from "./socket.ts";
import { createClientTrustStore, DEVICE_KEY_ITEM, type ClientTrustStorage } from "./trustStore.ts";

const environmentId = "fixture-env";
const deviceId = "fixture-device";
const encode = (text: string) => new TextEncoder().encode(text);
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
    send: (bytes) => packets.push(bytes),
    close() {},
  };
  return {
    wire,
    packets,
    open: () => listeners?.open(),
    deliver: (bytes: Uint8Array) => listeners?.message(bytes),
  };
}

async function serverHandshake(socket: ReturnType<typeof fakeSocket>, mac: NoiseIdentity) {
  const psk = deriveEnrollmentPsk(primitives, typed.secret, environmentId);
  const hs = createNoiseHandshake(primitives, {
    identity: mac,
    role: "responder",
    prologue: sshCodeNoisePrologue("XXpsk3", environmentId),
    pattern: "XXpsk3",
    psk,
  });
  psk.fill(0);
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

describe("review 2: corrupt-key repair interrupted during commit", () => {
  // Round 1's reproduction only asserts that no all-zero key lands. It also passes if the
  // commit fails with "corrupt", which would strand the key the Mac already enrolled.
  it("still persists the key the Mac authenticated, with its pin, after the socket stops", async () => {
    const macKey = generateKeyPair(primitives);
    const mac = new NoiseIdentity(primitives, macKey.privateKey);
    macKey.privateKey.fill(0);
    const items = new Map<string, string | Uint8Array>([[DEVICE_KEY_ITEM, "broken-key"]]);
    const commitEntered = deferred<void>();
    const releaseCommit = deferred<void>();
    const commitSettled = deferred<unknown>();
    let calls = 0;
    const transact: ClientTrustStorage["transact"] = async (_keys, _mode, operation) => {
      const call = ++calls;
      if (call === 2) {
        commitEntered.resolve();
        await releaseCommit.promise;
      }
      try {
        return operation({
          get: (key) => items.get(key),
          set: (key, value) => {
            items.set(key, typeof value === "string" ? value : value.slice());
          },
          delete: (key) => {
            items.delete(key);
          },
        });
      } catch (error) {
        if (call === 2) commitSettled.resolve(error);
        throw error;
      } finally {
        if (call === 2) commitSettled.resolve(undefined);
      }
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
      clock: { now: () => 0, schedule: () => () => {} },
      enrolledAt: () => "2026-01-01T00:00:00.000Z",
      openSocket: () => {
        const socket = fakeSocket();
        sockets.push(socket);
        return socket.wire;
      },
      orchestrationProtocol: 7,
      client: { surface: "web", appVersion: "test" },
      enrollment: typed,
      onEvent: () => {},
      retryDelay: () => undefined,
    });
    const socket = await sockets.next();
    const server = await serverHandshake(socket, mac);
    try {
      const enrolledClientKey = server.remoteStaticKey.slice();
      socket.deliver(
        await server.transport.sendRecord({
          kind: Kind.CONTROL,
          flags: FIN,
          streamId: 0,
          data: encode(
            JSON.stringify({ t: "ready", v: 1, vmax: 1, deviceId, require: true, mixed: false }),
          ),
        }),
      );
      await commitEntered.promise;
      conn.close();
      await expect(conn.done).resolves.toEqual({ state: "stopped" });
      releaseCommit.resolve();
      await expect(commitSettled.promise).resolves.toBeUndefined();

      const stored = await trust.readDeviceKey();
      expect(stored && primitives.equal(stored.publicKey, enrolledClientKey)).toBe(true);
      stored?.privateKey.fill(0);
      expect((await trust.readPin(environmentId))?.deviceId).toBe(deviceId);
    } finally {
      releaseCommit.resolve();
      server.transport.close();
      mac.close();
    }
  });
});
