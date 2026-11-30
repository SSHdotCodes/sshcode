import { describe, expect, it } from "vite-plus/test";
import { decodeRecord, encodeRecord, MAX_RECORD_DATA_BYTES, type RecordFrame } from "./records.ts";
import { FIN, Kind, readCredit, STREAM_INITIAL_CREDIT } from "./stream-protocol.ts";
import {
  createStreamSession,
  type EncryptedStreamSession,
  type RequestHead,
  type StreamClock,
  type StreamSessionEvent,
} from "./streams.ts";
import type { NoiseTransport } from "./transport.ts";

const encoder = new TextEncoder();
const request = { m: "POST", p: "/api/upload", h: [], ws: false } satisfies RequestHead;
const socketRequest = { ...request, m: "GET", p: "/socket", ws: true };
const headBytes = encoder.encode(JSON.stringify(request));
const chunk = new Uint8Array(MAX_RECORD_DATA_BYTES).fill(23);
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

class FakeClock implements StreamClock {
  #time = 0;
  #sequence = 0;
  readonly #jobs = new Map<number, { time: number; run: () => void }>();
  readonly now = () => this.#time;
  readonly schedule = (delay: number, run: () => void) => {
    const id = this.#sequence++;
    this.#jobs.set(id, { time: this.#time + delay, run });
    return () => {
      this.#jobs.delete(id);
    };
  };

  async advance(delta = 0) {
    const target = this.#time + delta;
    await flush();
    while (true) {
      let next = Infinity;
      for (const job of this.#jobs.values()) next = Math.min(next, job.time);
      if (next > target) break;
      this.#time = next;
      const due = [...this.#jobs].filter(([, job]) => job.time === next);
      for (const [id, job] of due) {
        if (this.#jobs.delete(id)) job.run();
      }
      await flush();
    }
    this.#time = target;
  }
}

type Role = "client" | "server";
const opposite = (role: Role): Role => (role === "client" ? "server" : "client");
const wire = (
  kind: number,
  id: number,
  data: Uint8Array = new Uint8Array(),
  flags = 0,
): RecordFrame => ({ kind, streamId: id, data, flags });

function pack(record: RecordFrame) {
  const plaintext = encodeRecord(record);
  const envelope = new Uint8Array(plaintext.length + 16);
  envelope.set(plaintext);
  return envelope;
}

function unpack(bytes: Uint8Array) {
  return decodeRecord(bytes.subarray(0, -16));
}

function fakeTransport(options: { failSeal?: boolean } = {}): NoiseTransport {
  let closed = false;
  let sending = false;
  let receiving = false;
  return {
    send: async () => {
      throw new Error("Expected padded send");
    },
    receive: async () => {
      throw new Error("Expected padded receive");
    },
    async sendRecord(record) {
      if (closed || sending || options.failSeal) throw new Error("Fake seal failure");
      sending = true;
      await Promise.resolve();
      sending = false;
      return pack(record);
    },
    async receiveRecord(bytes) {
      if (closed || receiving) throw new Error("Fake open failure");
      receiving = true;
      await Promise.resolve();
      receiving = false;
      return unpack(bytes);
    },
    close() {
      closed = true;
    },
  };
}

interface Trace {
  readonly role: Role;
  readonly at: number;
  readonly arrives: number;
  readonly size: number;
  readonly kind: number;
  readonly id: number;
  readonly flags: number;
  readonly value: number | undefined;
}

interface LinkOptions {
  readonly rawPeer?: Role;
  readonly transports?: Record<Role, NoiseTransport>;
  readonly clock?: FakeClock;
  readonly channel?: boolean;
  readonly canSendData?: () => boolean;
  readonly inflateRpc?: (bytes: Uint8Array, limit: number) => Uint8Array;
  readonly drop?: (from: Role, record: RecordFrame) => boolean;
  readonly changeCiphertext?: (from: Role, bytes: Uint8Array) => Uint8Array;
}

/** The socket accepts a write immediately, ahead of the slow part of the link. */
function makeLink(options: LinkOptions = {}) {
  const clock = options.clock ?? new FakeClock();
  const sent: Trace[] = [];
  const rate = { client: Infinity, server: Infinity }; // bytes/ms
  const delay = { client: 0, server: 0 };
  const handoffDelay = { client: 0, server: 0 };
  const holdUntil = { client: 0, server: 0 };
  const bufferedBytes = { client: 0, server: 0 };
  const serialized = { client: 0, server: 0 };
  const delivered = { client: 0, server: 0 };
  const events: Record<Role, StreamSessionEvent[]> = { client: [], server: [] };
  const onEvent: Partial<Record<Role, (event: StreamSessionEvent) => boolean | void>> = {};
  const endpoints: Partial<Record<Role, EncryptedStreamSession>> = {};

  function send(role: Role, bytes: Uint8Array, record: RecordFrame | undefined) {
    const at = clock.now();
    serialized[role] = Math.max(at, serialized[role]) + bytes.length / rate[role];
    const arrives = Math.max(serialized[role] + delay[role], delivered[role], holdUntil[role]);
    delivered[role] = arrives;
    if (record) {
      sent.push({
        role,
        at,
        arrives,
        size: bytes.length,
        kind: record.kind,
        id: record.streamId,
        flags: record.flags,
        value: record.kind === Kind.CREDIT ? readCredit(record.data) : record.data[0],
      });
      if (options.drop?.(role, record)) return;
    }
    if (opposite(role) !== options.rawPeer) {
      const payload = options.changeCiphertext?.(role, bytes) ?? bytes;
      bufferedBytes[role] += bytes.length;
      clock.schedule(arrives - at, () => {
        bufferedBytes[role] -= bytes.length;
        endpoints[opposite(role)]?.receiveCiphertext(payload);
      });
    }
  }

  function setup(role: Role) {
    const base = {
      channel: options.channel ?? false,
      clock,
      transport: options.transports?.[role] ?? fakeTransport(),
      onEvent(event: StreamSessionEvent) {
        if (onEvent[role]?.(event) !== false) events[role].push(event);
      },
    };
    // React Native's socket exists without this property being populated.
    const socket = {
      bufferedAmount: undefined,
      send(bytes: Uint8Array) {
        send(role, bytes, options.transports ? undefined : unpack(bytes));
        if (handoffDelay[role] > 0) {
          return new Promise<void>((resolve) => clock.schedule(handoffDelay[role], resolve));
        }
      },
    };
    expect(socket.bufferedAmount).toBeUndefined();
    return createStreamSession(
      role === "server"
        ? {
            ...base,
            role,
            sendCiphertext: socket.send,
            ...(options.canSendData && { canSendData: options.canSendData }),
          }
        : {
            ...base,
            role,
            sendCiphertext: socket.send,
            ...(options.inflateRpc && { inflateRpc: options.inflateRpc }),
          },
    );
  }

  const client = (endpoints.client = setup("client"));
  const server = (endpoints.server = setup("server"));
  return {
    clock,
    client,
    server,
    sent,
    events,
    onEvent,
    rate,
    delay,
    handoffDelay,
    holdUntil,
    bufferedBytes,
    inject(from: Role, record: RecordFrame) {
      send(from, pack(record), record);
    },
  };
}

type Link = ReturnType<typeof makeLink>;

function ofType<T extends StreamSessionEvent["type"]>(link: Link, role: Role, type: T) {
  return link.events[role].filter(
    (event): event is Extract<StreamSessionEvent, { type: T }> => event.type === type,
  );
}

function byKind(link: Link, role: Role, kind: number) {
  return link.sent.filter((record) => record.role === role && record.kind === kind);
}

async function openHttp(link: Link, fin = true) {
  const client = await link.client.openStream(request, { fin });
  await link.clock.advance();
  const server = ofType(link, "server", "request").at(-1)!.stream;
  return { client, server };
}

async function openSocket(link: Link) {
  const client = await link.client.openStream(socketRequest);
  await link.clock.advance();
  const server = ofType(link, "server", "request").at(-1)!.stream;
  await server.respond({ s: 101 });
  await link.clock.advance();
  return { client, server };
}

function rawOpen(link: Link, id = 1, fin = false) {
  link.inject("client", wire(Kind.REQ_HEAD, id, headBytes, fin ? FIN : 0));
}

function expectAlive(link: Link, role: Role) {
  expect(ofType(link, role, "session-close")).toEqual([]);
}

// Independent review 1 of t3/push-e2e-streams at f70e2c6f2a. Each test states the
// behaviour the specification asks for and fails on the reviewed code.
describe("E3 review 1", () => {
  it("a healthy upload is not idle-reset while the client's own writer is busy with a large RPC", async () => {
    const link = makeLink();
    const { client } = await openHttp(link, false);
    link.rate.client = 125; // 1 Mbit/s uplink, in bytes per millisecond
    // About 72 s of uplink at 1 Mbit/s; RPC (P2) always beats BODY (P3).
    const rpc = link.client.writeRpc("x".repeat(9_000_000));
    const body = client.writeBody(chunk).catch(() => "rejected");
    await link.clock.advance(65_000);
    // The client is sending continuously and has a BODY ready within credit, yet
    // the server sees no BODY for 60 s and resets the stream as idle.
    expect(byKind(link, "server", Kind.RESET)).toEqual([]);
    expectAlive(link, "server");
    await link.clock.advance(60_000);
    await rpc;
    await body;
  });

  it("a socket receiver pauses continuation credit until its consumer takes enough messages", async () => {
    const link = makeLink();
    const { client } = await openSocket(link);
    const firstWindow = (2 * STREAM_INITIAL_CREDIT) / chunk.length - 1;
    for (let index = 0; index < firstWindow; index++) {
      const write = client.writeMessage(chunk);
      await link.clock.advance(5);
      await write;
    }
    const written = (async () => {
      for (let index = firstWindow; index < 64; index++) await client.writeMessage(chunk);
    })();
    await link.clock.advance(100);
    const first = ofType(link, "server", "message");
    // The threshold is 256 KiB. Credit already on the wire can fill another
    // window less the frame that crossed the threshold.
    expect(first).toHaveLength(firstWindow);
    const countToThreshold = first.length - STREAM_INITIAL_CREDIT / chunk.length;
    for (const event of first.slice(0, countToThreshold)) {
      event.take();
      event.take();
    }
    await link.clock.advance(100);
    expect(ofType(link, "server", "message")).toHaveLength(first.length);
    first[countToThreshold]!.take();
    await link.clock.advance(100);
    expect(ofType(link, "server", "message").length).toBeGreaterThan(first.length);

    link.onEvent.server = (event) => {
      if (event.type === "message") event.take();
    };
    for (const event of ofType(link, "server", "message")) event.take();
    await link.clock.advance(100);
    await written;
    expect(ofType(link, "server", "message")).toHaveLength(64);
  });

  it("refused-stream RESETs to a peer that never reads stay bounded behind the server's memory gate", async () => {
    // The server adapter hands ciphertext to its Node socket immediately and
    // reports writableLength through canSendData (A-E3.1 local memory gate).
    // Here nothing drains, as when a malicious client stops reading its socket.
    let handedOff = 0;
    const gate = 1024 * 1024;
    const link = makeLink({ rawPeer: "client", canSendData: () => handedOff < gate });
    const tracked = link.server;
    const count = () =>
      (handedOff = link.sent
        .filter(({ role }) => role === "server")
        .reduce((total, { size }) => total + size, 0));
    for (let index = 0; index < 16; index++) rawOpen(link, 1 + 2 * index, true);
    await link.clock.advance();
    let id = 33;
    for (let batch = 0; batch < 10; batch++) {
      for (let index = 0; index < 10_000; index++, id += 2) {
        link.inject("client", wire(Kind.REQ_HEAD, id, new Uint8Array(), FIN));
      }
      await link.clock.advance();
      count();
      if (ofType(link, "server", "session-close").length > 0) break;
    }
    // Each 48-byte REQ_HEAD the peer sends is echoed as a 48-byte RESET 2 that
    // bypasses both the session window and canSendData. Either the session must
    // close as overloaded or the server's unread output must stay near the gate.
    const closed = ofType(link, "server", "session-close").length > 0;
    expect(closed || handedOff <= 2 * gate, `unread server output ${handedOff} bytes`).toBe(true);
    tracked.close();
  });
});
