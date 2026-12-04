import { describe, expect, it } from "vite-plus/test";

import { readyHandshake } from "../fixtures.ts";
import { nodeNoisePrimitives as primitives } from "../node.ts";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
  type NoiseTransport,
} from "../noise.ts";
import { generateKeyPair } from "../primitives.ts";
import { FIN, Kind } from "../stream-protocol.ts";
import type { StreamClock } from "../streams.ts";
import {
  startE2eClient,
  type E2eClientEvent,
  type E2eClientOptions,
  type E2eWireSocket,
} from "./socket.ts";
import {
  ClientTrustError,
  createClientTrustStore,
  DEVICE_KEY_ITEM,
  PIN_ITEM_PREFIX,
  SERVER_KEY_ITEM_PREFIX,
} from "./trustStore.ts";

/**
 * Session mode on the client (`socket.ts`): with no pin, the login goes inside message 3 under a
 * key made for that one socket, and the server's key is remembered on the first `ready`.
 */

const environmentId = "fixture-env";
const wall = "2026-12-03T00:00:00.000Z";
const loginUrl = "/ws?wsTicket=fixture-ticket&clientSurface=web";
/** The login as a client makes it: a proof for the one handshake it is asked for. */
const loginFor = (handshake: string) => ({ url: loginUrl, dpop: `proof-of:${handshake}` });
const login = async (handshake: string) => loginFor(handshake);
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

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

function fakeSocket() {
  const packets = queue<Uint8Array>();
  let listeners: Parameters<E2eWireSocket["listen"]>[0] | undefined;
  let sent = 0;
  const wire: E2eWireSocket = {
    listen(events) {
      listeners = events;
      return () => {
        listeners = undefined;
      };
    },
    send(bytes) {
      sent++;
      packets.push(bytes);
    },
    close: () => {},
  };
  return {
    wire,
    packets,
    sent: () => sent,
    open: () => listeners?.open(),
    deliver: (bytes: Uint8Array) => listeners?.message(bytes),
    /** The far end closes the socket. */
    drop: () => listeners?.close(),
  };
}

function identity() {
  const pair = generateKeyPair(primitives);
  const noise = new NoiseIdentity(primitives, pair.privateKey);
  pair.privateKey.fill(0);
  return { noise, publicKey: pair.publicKey };
}

function fixture() {
  const mac = identity();
  const items = new Map<string, string | Uint8Array>();
  const trust = createClientTrustStore({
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
    watchPin: () => () => {},
  });
  // Nothing here waits on a timer; a handshake that stalls fails the test by timing out.
  const clock: StreamClock = { now: () => 0, schedule: () => () => {} };
  const sockets = queue<ReturnType<typeof fakeSocket>>();
  const events = queue<E2eClientEvent>();
  const transports: NoiseTransport[] = [];
  const clients: Array<ReturnType<typeof startE2eClient>> = [];
  return {
    mac,
    items,
    trust,
    sockets,
    events,
    start(overrides: Partial<E2eClientOptions> = {}, withLogin = true) {
      const client = startE2eClient({
        address: "https://mac.example",
        environmentId,
        primitives,
        trust,
        clock,
        enrolledAt: () => wall,
        openSocket: () => {
          const socket = fakeSocket();
          sockets.push(socket);
          return socket.wire;
        },
        orchestrationProtocol: 7,
        client: { surface: "web", appVersion: "test" },
        onEvent: events.push,
        retryDelay: () => undefined,
        ...(withLogin ? { session: login } : {}),
        ...overrides,
      });
      clients.push(client);
      return client;
    },
    /**
     * What a server from before the hybrid handshake does with a version 2 first message, and
     * what a path that blocks it looks like: the socket closes with no answer.
     */
    async refuse(socket: ReturnType<typeof fakeSocket>) {
      socket.open();
      const first = await socket.packets.next();
      expect([...first.subarray(0, 6)]).toEqual([84, 51, 69, 50, 2, 1]);
      socket.drop();
    },
    /**
     * The Mac's side of one socket up to message 2, in whichever protocol version the client
     * started. `newest` is the newest version that Mac says it runs.
     */
    async answer(socket: ReturnType<typeof fakeSocket>, as = mac, newest = 1) {
      socket.open();
      const first = await socket.packets.next();
      const version = first[4]!;
      expect([...first.subarray(0, 4), first[5]]).toEqual([84, 51, 69, 50, 1]);
      expect(version).toBeLessThanOrEqual(newest);
      const hybrid = version === 2;
      const handshake = createNoiseHandshake(primitives, {
        identity: as.noise,
        role: "responder",
        pattern: "XX",
        prologue: sshCodeNoisePrologue("XX", environmentId, hybrid ? first[6] : undefined),
        hybrid,
      });
      await handshake.readMessage(first.subarray(hybrid ? 7 : 6));
      const body = await handshake.writeMessage(encode(`{"v":${version},"vmax":${newest}}`));
      const transcript = Buffer.from(handshake.handshakeHash()).toString("base64url");
      socket.deliver(Uint8Array.of(2, ...body));
      return {
        version,
        /** The handshake hash after message 2, as this end holds it. */
        transcript,
        /** Message 3 as the Mac decrypts it, and the session keys. */
        async finish() {
          const third = await socket.packets.next();
          const payload = JSON.parse(decode(await handshake.readMessage(third.subarray(1)))) as {
            readonly session?: unknown;
          };
          const { transport, remoteStaticKey } = await readyHandshake(handshake);
          transports.push(transport);
          const control = async (data: object) =>
            socket.deliver(
              await transport.sendRecord({
                kind: Kind.CONTROL,
                flags: FIN,
                streamId: 0,
                data: encode(JSON.stringify(data)),
              }),
            );
          return { payload, clientKey: remoteStaticKey, control };
        },
        close: () => handshake.close(),
      };
    },
    cleanup() {
      for (const client of clients) client.close();
      for (const transport of transports) transport.close();
      mac.noise.close();
    },
  };
}

const ready = { t: "ready", v: 1, vmax: 1, deviceId: "session", require: false, mixed: false };

describe("session mode", () => {
  it("carries the login in message 3 under a throwaway key and remembers the Mac's key on ready", async () => {
    const f = fixture();
    try {
      const keys: Uint8Array[] = [];
      const transcripts: string[] = [];
      for (const round of [1, 2]) {
        f.start();
        const socket = await f.sockets.next();
        const answered = await f.answer(socket);
        const server = await answered.finish();
        // The login was made for this handshake: its proof names the transcript the Mac holds.
        expect(server.payload.session).toEqual(loginFor(answered.transcript));
        transcripts.push(answered.transcript);
        keys.push(server.clientKey);
        // Trust is written only once `ready` has decrypted, as in typed enrollment.
        if (round === 1) expect(await f.trust.readServerKey(environmentId)).toBeUndefined();
        await server.control(ready);
        expect(await f.events.next()).toMatchObject({ type: "open" });
        expect(await f.trust.readServerKey(environmentId)).toEqual(f.mac.publicKey);
        // A login pins nothing: no `pinned` and nothing else follows message 3.
        expect(socket.sent()).toBe(2);
      }
      // Nothing of this device is enrolled or reused: a new key per socket, none stored.
      expect(Buffer.from(keys[0]!).equals(Buffer.from(keys[1]!))).toBe(false);
      // Nor is a login: each handshake has its own transcript, so each proof is its own.
      expect(transcripts[0]).not.toBe(transcripts[1]);
      expect([...f.items.keys()]).toEqual([SERVER_KEY_ITEM_PREFIX + environmentId]);
    } finally {
      f.cleanup();
    }
  });

  it("attack: an answer from another key never receives the login once a key is remembered", async () => {
    const f = fixture();
    try {
      await f.trust.rememberServerKey(environmentId, f.mac.publicKey, wall);
      const client = f.start();
      const socket = await f.sockets.next();
      const impostor = identity();
      const server = await f.answer(socket, impostor);
      await expect(client.done).resolves.toEqual({ state: "blocked", reason: "identity-changed" });
      // Message 1 only: message 3, which holds the login, was never written.
      expect(socket.sent()).toBe(1);
      expect(await f.trust.readServerKey(environmentId)).toEqual(f.mac.publicKey);
      server.close();
      impostor.noise.close();
    } finally {
      f.cleanup();
    }
  });

  it("attack: whoever answers a first connection reads a login that names their handshake only", async () => {
    // Attack covered (security review F2): on first use nothing says who holds the answering
    // key. Someone on the path answers with a key of their own, decrypts message 3 and takes
    // the login to the real Mac. The proof in it names the handshake they ran with the client,
    // which is not the one they can run with the Mac.
    const f = fixture();
    try {
      f.start();
      const impostor = identity();
      const stolen = await f.answer(await f.sockets.next(), impostor);
      const read = await stolen.finish();
      expect(read.payload.session).toEqual(loginFor(stolen.transcript));

      // The same client's handshake with the Mac itself has another transcript.
      f.start();
      const honest = await f.answer(await f.sockets.next());
      expect(honest.transcript).not.toBe(stolen.transcript);
      honest.close();
      impostor.noise.close();
    } finally {
      f.cleanup();
    }
  });

  it("a login that cannot be made ends the attempt before message 3", async () => {
    const f = fixture();
    try {
      const client = f.start({ session: () => Promise.reject(new Error("no key")) });
      const socket = await f.sockets.next();
      const answered = await f.answer(socket);
      await expect(client.done).resolves.toEqual({ state: "blocked", reason: "session-invalid" });
      expect(socket.sent()).toBe(1);
      answered.close();
    } finally {
      f.cleanup();
    }
  });

  it("reports a refused login and does not remember the key that refused it", async () => {
    const f = fixture();
    try {
      const client = f.start();
      const server = await (await f.answer(await f.sockets.next())).finish();
      await server.control({ t: "close", reason: "session-invalid", message: "No." });
      await expect(client.done).resolves.toEqual({ state: "blocked", reason: "session-invalid" });
      expect(await f.trust.readServerKey(environmentId)).toBeUndefined();
    } finally {
      f.cleanup();
    }
  });

  it("an enrolled device never sends a login: the pin wins", async () => {
    const f = fixture();
    try {
      const staged = await f.trust.prepareEnrollment(environmentId, () =>
        generateKeyPair(primitives),
      );
      const deviceKey = Uint8Array.from(staged.key.publicKey);
      await staged.commit({ v: 1, publicKey: f.mac.publicKey, enrolledAt: wall, deviceId: "d1" });
      staged.key.privateKey.fill(0);
      f.start();
      const socket = await f.sockets.next();
      const server = await (await f.answer(socket)).finish();
      expect(server.payload.session).toBeUndefined();
      expect(server.clientKey).toEqual(deviceKey);
      await server.control({ ...ready, deviceId: "d1" });
      expect(await f.events.next()).toMatchObject({ type: "open" });
      // The enrolled path is unchanged: `pinned` follows `ready`, and no key is "seen".
      expect(socket.sent()).toBe(3);
      expect([...f.items.keys()].toSorted()).toEqual(
        [DEVICE_KEY_ITEM, PIN_ITEM_PREFIX + environmentId].toSorted(),
      );
    } finally {
      f.cleanup();
    }
  });

  it("without a login an unpinned client still stops at enrollment-required", async () => {
    const f = fixture();
    try {
      await expect(f.start({}, false).done).resolves.toEqual({
        state: "blocked",
        reason: "enrollment-required",
      });
      expect(f.sockets.entries).toHaveLength(0);
    } finally {
      f.cleanup();
    }
  });
});

describe("protocol version 2, the hybrid handshake", () => {
  const VERSION_ITEM = `t3code.e2e.version.${environmentId}`;
  const ready2 = { ...ready, v: 2, vmax: 2 };
  const openedVersion = async (f: ReturnType<typeof fixture>) => {
    const event = await f.events.next();
    return event.type === "open" ? event.ready.version : event.type;
  };

  it("a server that runs it: the client stops before message 3, starts again, and remembers", async () => {
    const f = fixture();
    try {
      f.start();
      // Nothing known, so version 1 first. Message 2 says the Mac runs version 2.
      const probe = await f.sockets.next();
      expect((await f.answer(probe, f.mac, 2)).version).toBe(1);
      // A second socket, in version 2. The first carried message 1 and nothing else: the
      // login never left under the older handshake.
      const socket = await f.sockets.next();
      expect(probe.sent()).toBe(1);
      const answered = await f.answer(socket, f.mac, 2);
      expect(answered.version).toBe(2);
      const server = await answered.finish();
      expect(server.payload).toMatchObject({
        v: 2,
        vmax: 2,
        session: loginFor(answered.transcript),
      });
      await server.control(ready2);
      expect(await openedVersion(f)).toBe(2);
      expect(await f.trust.readServerVersion(environmentId)).toBe(2);

      // The next connection starts with it: one socket.
      f.start();
      const again = await f.answer(await f.sockets.next(), f.mac, 2);
      expect(again.version).toBe(2);
      await (await again.finish()).control(ready2);
      expect(await openedVersion(f)).toBe(2);
      expect(f.sockets.entries).toHaveLength(0);
    } finally {
      f.cleanup();
    }
  });

  it("a server from before it: version 1 as ever, and nothing is written", async () => {
    const f = fixture();
    try {
      f.start();
      const socket = await f.sockets.next();
      const server = await (await f.answer(socket)).finish();
      // The client says what it could have run; an older server ignores that.
      expect(server.payload).toMatchObject({ v: 1, vmax: 2 });
      await server.control(ready);
      expect(await openedVersion(f)).toBe(1);
      expect(f.items.has(VERSION_ITEM)).toBe(false);
    } finally {
      f.cleanup();
    }
  });

  it("a server rolled back to before it: version 1 follows in the same run", async () => {
    const f = fixture();
    try {
      await f.trust.rememberServerVersion(environmentId, 2);
      const client = f.start();
      await f.refuse(await f.sockets.next());
      const answered = await f.answer(await f.sockets.next());
      const server = await answered.finish();
      expect(server.payload).toMatchObject({ v: 1, session: loginFor(answered.transcript) });
      await server.control(ready);
      expect(await openedVersion(f)).toBe(1);
      expect(await f.trust.readServerVersion(environmentId)).toBe(1);
      client.close();
    } finally {
      f.cleanup();
    }
  });

  it("attack: with version 2 blocked on the path, no session is made in version 1 either", async () => {
    // Whoever carries the traffic drops every version 2 socket, hoping for the older
    // handshake. The Mac's message 2 still says it runs version 2, under its own key, so the
    // client never sends message 3 in version 1. The attacker gets a failed connection.
    for (const remembered of [undefined, 2]) {
      const f = fixture();
      try {
        if (remembered) await f.trust.rememberServerVersion(environmentId, remembered);
        const client = f.start();
        const sockets: Array<ReturnType<typeof fakeSocket>> = [];
        const outcome = (async () => {
          for (;;) {
            const socket = await f.sockets.next();
            sockets.push(socket);
            // Version 1 gets an honest answer; version 2 is dropped.
            socket.open();
            const first = await socket.packets.next();
            socket.packets.entries.unshift(first);
            if (first[4] === 2) await f.refuse(socket);
            else await f.answer(socket, f.mac, 2);
          }
        })();
        void outcome.catch(() => {});
        await expect(client.done).resolves.toEqual({ state: "transient", reason: "message-2" });
        // Message 1 only, on every socket: no login, no device key, in either version.
        expect(sockets.length).toBeGreaterThanOrEqual(3);
        expect(sockets.length).toBeLessThanOrEqual(4);
        for (const socket of sockets) expect(socket.sent()).toBe(1);
        expect(await f.trust.readServerKey(environmentId)).toBeUndefined();
      } finally {
        f.cleanup();
      }
    }
  });

  it("attack: a version 1 answer claiming less than this handshake's version is refused", async () => {
    const f = fixture();
    try {
      await f.trust.rememberServerVersion(environmentId, 2);
      const client = f.start();
      const socket = await f.sockets.next();
      // A version 2 handshake whose message 2 says "v":1.
      socket.open();
      const first = await socket.packets.next();
      const handshake = createNoiseHandshake(primitives, {
        identity: f.mac.noise,
        role: "responder",
        pattern: "XX",
        prologue: sshCodeNoisePrologue("XX", environmentId, first[6]),
        hybrid: true,
      });
      await handshake.readMessage(first.subarray(7));
      socket.deliver(
        Uint8Array.of(2, ...(await handshake.writeMessage(encode('{"v":1,"vmax":2}')))),
      );
      await expect(client.done).resolves.toEqual({ state: "transient", reason: "message-2" });
      expect(socket.sent()).toBe(1);
      handshake.close();
    } finally {
      f.cleanup();
    }
  });
});

describe("the remembered server key", () => {
  it("keeps the first key: a different one is refused, a local forget clears it", async () => {
    const f = fixture();
    try {
      const other = identity();
      await f.trust.rememberServerKey(environmentId, f.mac.publicKey, wall);
      await f.trust.rememberServerKey(environmentId, f.mac.publicKey, wall);
      await expect(
        f.trust.rememberServerKey(environmentId, other.publicKey, wall),
      ).rejects.toMatchObject({ reason: "changed" });
      expect(await f.trust.readServerKey(environmentId)).toEqual(f.mac.publicKey);
      // Per environment, and separate from pins.
      expect(await f.trust.readServerKey("another-env")).toBeUndefined();
      expect(await f.trust.readPin(environmentId)).toBeUndefined();
      await f.trust.forgetServerKey(environmentId);
      expect(await f.trust.readServerKey(environmentId)).toBeUndefined();
      await f.trust.rememberServerKey(environmentId, other.publicKey, wall);
      expect(await f.trust.readServerKey(environmentId)).toEqual(other.publicKey);
      other.noise.close();
    } finally {
      f.cleanup();
    }
  });

  it("an unreadable entry is an error, never a first use", async () => {
    const f = fixture();
    try {
      for (const bad of ["{", '{"v":2,"s":"x"}', JSON.stringify({ v: 1, s: "short" })]) {
        f.items.set(SERVER_KEY_ITEM_PREFIX + environmentId, bad);
        await expect(f.trust.readServerKey(environmentId)).rejects.toBeInstanceOf(ClientTrustError);
        await expect(
          f.trust.rememberServerKey(environmentId, f.mac.publicKey, wall),
        ).rejects.toMatchObject({ reason: "corrupt" });
        // And the client does not connect past it.
        await expect(f.start().done).resolves.toEqual({
          state: "blocked",
          reason: "store-corrupt",
        });
      }
      expect(f.sockets.entries).toHaveLength(0);
    } finally {
      f.cleanup();
    }
  });
});
