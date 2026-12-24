// @effect-diagnostics-next-line nodeBuiltinImport:off -- This test checks the writer's source.
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { nodeNoisePrimitives as node } from "./node.ts";
import { createNoiseHandshake, NoiseIdentity, sshCodeNoisePrologue } from "./noise.ts";
import { copyBytes, type NoisePrimitives } from "./primitives.ts";
import {
  decodeRecord,
  encodeRecord,
  MAX_RECORD_BYTES,
  MAX_RECORD_DATA_BYTES,
  type RecordFrame,
} from "./records.ts";
import {
  creditData,
  DEFLATE,
  EOM,
  FIN,
  Kind,
  readCredit,
  RPC_QUEUE_LIMIT,
  SOCKET_MESSAGE_LIMIT,
  STREAM_INITIAL_CREDIT,
  STREAM_MAX_CREDIT,
  TEXT,
} from "./stream-protocol.ts";
import {
  createStreamSession,
  type ControlMessage,
  type EncryptedStreamSession,
  type RequestHead,
  type StreamClock,
  type StreamSessionEvent,
} from "./streams.ts";
import { createTransport, type NoiseTransport } from "./transport.ts";
import {
  INITIAL_SESSION_WINDOW,
  SESSION_CREDIT_THRESHOLD,
  SessionWindow,
} from "./stream-window.ts";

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

describe("E3 stream life cycle", () => {
  it.each(["RESET", "FIN"])(
    "client discards every eligible late record kind after %s",
    async (finish) => {
      const link = makeLink({ rawPeer: "server" });
      const stream = await link.client.openStream(request, { fin: true });
      await link.clock.advance();
      const id = stream.id;
      const response = wire(Kind.RES_HEAD, id, encoder.encode('{"s":204}'), FIN);
      const reset = wire(Kind.RESET, id, Uint8Array.of(1));
      link.inject("server", finish === "FIN" ? response : reset);
      await link.clock.advance();
      const events = link.events.client.length;
      for (const late of [
        wire(Kind.BODY, id, chunk),
        wire(Kind.CREDIT, id, creditData(1)),
        response,
        reset,
        wire(Kind.WS_CLOSE, id, Uint8Array.of(3, 232)),
      ])
        link.inject("server", late);
      await link.clock.advance(10);
      expect(link.events.client).toHaveLength(events);
      expect(byKind(link, "client", Kind.RESET)).toEqual([]);
      expectAlive(link, "client");
      await link.client.writeRpc("still available");
    },
  );

  it.each(["RESET", "FIN"])(
    "drops late BODY/CREDIT/RES_HEAD/RESET/WS_CLOSE after %s; session stays",
    async (finish) => {
      const link = makeLink({ rawPeer: "client" });
      rawOpen(link, 1, true);
      await link.clock.advance();
      const stream = ofType(link, "server", "request")[0]!.stream;
      if (finish === "RESET") stream.reset();
      else await stream.respond({ s: 204 }, true);
      await link.clock.advance();
      const resetsBefore = byKind(link, "server", Kind.RESET).length;
      for (const kind of [Kind.BODY, Kind.CREDIT, Kind.RES_HEAD, Kind.RESET, Kind.WS_CLOSE]) {
        link.inject("client", wire(kind, 1));
      }
      rawOpen(link, 3, true);
      await link.clock.advance();
      expect(ofType(link, "server", "request").map(({ stream }) => stream.id)).toEqual([1, 3]);
      expect(byKind(link, "server", Kind.RESET)).toHaveLength(resetsBefore);
      expectAlive(link, "server");
    },
  );

  it("client RESET while server BODY is in flight drops the BODY and keeps both sessions", async () => {
    const link = makeLink();
    const { client, server } = await openHttp(link);
    await server.respond({ s: 200 });
    await link.clock.advance();
    link.holdUntil.server = 100;
    await server.writeBody(chunk, true);
    client.reset();
    await link.clock.advance(100);
    expect(ofType(link, "client", "body")).toEqual([]);
    expect(byKind(link, "client", Kind.RESET).at(-1)?.value).toBe(1);
    expectAlive(link, "client");
    expectAlive(link, "server");
  });

  it("delivers an early 413 and its whole body; the server sends no RESET", async () => {
    const link = makeLink();
    const { client, server } = await openHttp(link, false);
    link.delay.client = 30;
    await client.writeBody(chunk);
    await server.respond({ s: 413 });
    await server.writeBody(Uint8Array.of(1, 2, 3), true);
    await link.clock.advance(50);
    expect(ofType(link, "client", "response").map(({ head }) => head.s)).toEqual([413]);
    expect(
      ofType(link, "client", "body").map(({ bytes, fin }) => [Array.from(bytes), fin]),
    ).toEqual([[[1, 2, 3], true]]);
    expect(ofType(link, "client", "stream-end")[0]?.end).toEqual({ kind: "complete" });
    expect(byKind(link, "server", Kind.RESET)).toEqual([]);
    expect(byKind(link, "client", Kind.RESET).at(-1)?.value).toBe(1);
    expect(ofType(link, "server", "body")).toEqual([]);
    expect(byKind(link, "server", Kind.CREDIT).filter(({ id }) => id !== 0)).toEqual([]);
    await expect(client.writeBody(chunk)).rejects.toThrow();
    expectAlive(link, "server");
  });

  it("early response still enforces the remaining upload credit on discarded bytes", async () => {
    const link = makeLink({ rawPeer: "client" });
    rawOpen(link);
    await link.clock.advance();
    await ofType(link, "server", "request")[0]!.stream.respond({ s: 413 }, true);
    for (let index = 0; index <= STREAM_INITIAL_CREDIT / chunk.length; index++) {
      link.inject("client", wire(Kind.BODY, 1, chunk));
    }
    await link.clock.advance();
    expect(ofType(link, "server", "body")).toEqual([]);
    expect(byKind(link, "server", Kind.RESET).at(-1)?.value).toBe(4);
    expectAlive(link, "server");
  });

  it("cancel before REQ_HEAD left sends nothing", async () => {
    const link = makeLink();
    const abort = new AbortController();
    const opening = link.client.openStream(request, { signal: abort.signal });
    abort.abort();
    await opening;
    await link.clock.advance(20);
    expect(link.sent).toEqual([]);
    expect(link.client.stats().openStreams).toBe(0);
  });

  it.each([1, 2])("REQ_HEAD reuse or even id %i closes the session", async (badId) => {
    const link = makeLink({ rawPeer: "client" });
    rawOpen(link, 1, true);
    rawOpen(link, badId, true);
    await link.clock.advance();
    expect(ofType(link, "server", "session-close")[0]?.reason).toBe("protocol");
  });

  it.each([Kind.RES_HEAD, Kind.BODY, Kind.CREDIT, Kind.RESET, Kind.WS_CLOSE])(
    "id above highest on other kind %i closes the session",
    async (kind) => {
      const link = makeLink({ rawPeer: "client" });
      rawOpen(link, 1, true);
      link.inject("client", wire(kind, 3));
      await link.clock.advance();
      expect(ofType(link, "server", "session-close")[0]?.reason).toBe("protocol");
    },
  );

  it("even non-open id below highest closes instead of being discarded as late", async () => {
    const link = makeLink({ rawPeer: "client" });
    rawOpen(link, 3, true);
    link.inject("client", wire(Kind.BODY, 2));
    await link.clock.advance();
    expect(ofType(link, "server", "session-close")[0]?.reason).toBe("protocol");
  });

  it("credit overrun sends RESET 4 only", async () => {
    const link = makeLink({ rawPeer: "client" });
    rawOpen(link);
    for (let index = 0; index <= STREAM_INITIAL_CREDIT / chunk.length; index++) {
      link.inject("client", wire(Kind.BODY, 1, chunk));
    }
    await link.clock.advance();
    expect(ofType(link, "server", "body").length * chunk.length).toBe(STREAM_INITIAL_CREDIT);
    expect(byKind(link, "server", Kind.RESET).at(-1)?.value).toBe(4);
    expectAlive(link, "server");
  });

  it.each([0, STREAM_MAX_CREDIT, STREAM_MAX_CREDIT + 1])(
    "rejects CREDIT %i (zero, window > 1 MiB or increment > 1 MiB) with RESET 4",
    async (count) => {
      const link = makeLink({ rawPeer: "client" });
      rawOpen(link);
      link.inject("client", wire(Kind.CREDIT, 1, creditData(count)));
      await link.clock.advance();
      expect(byKind(link, "server", Kind.RESET).at(-1)?.value).toBe(4);
      expectAlive(link, "server");
    },
  );

  it("17th stream gets RESET 2 and moves highest; its later records are discarded", async () => {
    const link = makeLink({ rawPeer: "client" });
    for (let index = 0; index < 17; index++) rawOpen(link, 1 + 2 * index, true);
    link.inject("client", wire(Kind.BODY, 33, chunk));
    await link.clock.advance();
    expect(ofType(link, "server", "request")).toHaveLength(16);
    expect(byKind(link, "server", Kind.RESET).map(({ id, value }) => [id, value])).toEqual([
      [33, 2],
    ]);
    expectAlive(link, "server");
    rawOpen(link, 33, true);
    await link.clock.advance();
    expect(ofType(link, "server", "session-close")[0]?.reason).toBe("protocol");
  });

  it("client queues the 17th and later opens in FIFO order until slots free", async () => {
    const link = makeLink();
    const opens = Array.from({ length: 18 }, (_, index) =>
      link.client.openStream({ ...request, p: "/" + index }, { fin: true }),
    );
    await link.clock.advance();
    expect(link.client.stats()).toMatchObject({ openStreams: 16, pendingOpens: 2 });
    expect(byKind(link, "client", Kind.REQ_HEAD)).toHaveLength(16);
    const firstTwo = ofType(link, "server", "request").slice(0, 2);
    await Promise.all(firstTwo.map(({ stream }) => stream.respond({ s: 204 }, true)));
    await link.clock.advance(20);
    expect((await Promise.all(opens)).slice(-2).map(({ id }) => id)).toEqual([33, 35]);
    expect(
      ofType(link, "server", "request")
        .slice(-2)
        .map(({ head }) => head.p),
    ).toEqual(["/16", "/17"]);
    expect(byKind(link, "server", Kind.RESET)).toEqual([]);
  });

  it("a handler taking 90 seconds before RES_HEAD is never reset", async () => {
    const link = makeLink();
    const { server } = await openHttp(link);
    await link.clock.advance(90_000);
    await server.respond({ s: 204 }, true);
    await link.clock.advance();
    expect(ofType(link, "client", "response")[0]?.head.s).toBe(204);
    expect(byKind(link, "server", Kind.RESET)).toEqual([]);
  });

  it("a paused consumer with a full request window is never reset for five minutes", async () => {
    const link = makeLink();
    const { client, server } = await openHttp(link, false);
    for (let index = 0; index < STREAM_INITIAL_CREDIT / chunk.length; index++) {
      const write = client.writeBody(chunk);
      await link.clock.advance(20);
      await write;
    }
    const blocked = client.writeBody(chunk, true);
    await link.clock.advance(300_000);
    expect(byKind(link, "client", Kind.BODY)).toHaveLength(16);
    expect(byKind(link, "server", Kind.RESET)).toEqual([]);
    server.consume(chunk.length);
    await link.clock.advance(20);
    await blocked;
    expect(byKind(link, "client", Kind.BODY)).toHaveLength(17);
    expect(ofType(link, "server", "body").at(-1)?.fin).toBe(true);
  });

  it("stalled request body with unused credit gets RESET 6 at 60 seconds", async () => {
    const link = makeLink();
    await openHttp(link, false);
    await link.clock.advance(59_999);
    expect(byKind(link, "server", Kind.RESET)).toEqual([]);
    await link.clock.advance(1);
    expect(byKind(link, "server", Kind.RESET).at(-1)).toMatchObject({ value: 6, at: 60_000 });
    expectAlive(link, "server");
  });

  it("request idle restarts on non-empty BODY received on another stream", async () => {
    const link = makeLink();
    const first = await openHttp(link, false);
    const second = await openHttp(link, false);
    await link.clock.advance(59_000);
    await second.client.writeBody(chunk, true);
    await link.clock.advance(59_999);
    expect(byKind(link, "server", Kind.RESET)).toEqual([]);
    await link.clock.advance(1);
    expect(byKind(link, "server", Kind.RESET)).toMatchObject([
      { id: first.server.id, value: 6, at: 119_000 },
    ]);
  });

  it("early response frees an abandoned upload slot at 60 seconds with no RESET", async () => {
    const link = makeLink({ rawPeer: "client" });
    rawOpen(link);
    await link.clock.advance();
    const server = ofType(link, "server", "request")[0]!.stream;
    await server.respond({ s: 413 }, true);
    link.inject(
      "client",
      wire(Kind.CREDIT, 0, creditData(byKind(link, "server", Kind.RES_HEAD)[0]!.size)),
    );
    await link.clock.advance(59_999);
    expect(link.server.stats().openStreams).toBe(1);
    await link.clock.advance(1);
    expect(link.server.stats().openStreams).toBe(0);
    expect(ofType(link, "server", "stream-end")[0]?.end).toEqual({ kind: "complete" });
    link.inject("client", wire(Kind.BODY, 1, chunk, FIN));
    link.inject("client", wire(Kind.RESET, 1, Uint8Array.of(1)));
    rawOpen(link, 3, true);
    await link.clock.advance();
    expect(ofType(link, "server", "request").map(({ stream }) => stream.id)).toEqual([1, 3]);
    expect(ofType(link, "server", "body")).toEqual([]);
    expect(byKind(link, "server", Kind.RESET)).toEqual([]);
    expectAlive(link, "server");
  });

  it.each([
    ["REQ_HEAD ws:true + FIN", Kind.REQ_HEAD, FIN, true],
    ["socket BODY + FIN", Kind.BODY, FIN, true],
    ["HTTP BODY + EOM", Kind.BODY, EOM, false],
    ["HTTP BODY + TEXT", Kind.BODY, TEXT, false],
    ["HTTP WS_CLOSE", Kind.WS_CLOSE, 0, false],
  ] as const)("%s gets RESET 3", async (_name, kind, flags, socket) => {
    const link = makeLink({ rawPeer: "client" });
    const head = encoder.encode(JSON.stringify(socket ? socketRequest : request));
    if (kind !== Kind.REQ_HEAD) {
      link.inject("client", wire(Kind.REQ_HEAD, 1, head));
      await link.clock.advance();
      if (socket) await ofType(link, "server", "request")[0]!.stream.respond({ s: 101 });
    }
    link.inject("client", wire(kind, 1, kind === Kind.REQ_HEAD ? head : chunk, flags));
    await link.clock.advance();
    expect(byKind(link, "server", Kind.RESET).at(-1)?.value).toBe(3);
    expectAlive(link, "server");
  });

  it("socket message above 16 MiB gets WS_CLOSE 1009 and closes only the stream", async () => {
    const link = makeLink({ rawPeer: "client" });
    link.inject("client", wire(Kind.REQ_HEAD, 1, encoder.encode(JSON.stringify(socketRequest))));
    await link.clock.advance();
    await ofType(link, "server", "request")[0]!.stream.respond({ s: 101 });
    let remaining = SOCKET_MESSAGE_LIMIT;
    while (remaining > 0) {
      for (let n = 0; n < 16; n++) {
        link.inject("client", wire(Kind.BODY, 1, chunk));
        remaining -= chunk.length;
      }
      await link.clock.advance();
    }
    link.inject("client", wire(Kind.BODY, 1, Uint8Array.of(1), EOM));
    await link.clock.advance();
    expect(ofType(link, "server", "message")).toEqual([]);
    expect(ofType(link, "server", "stream-end")[0]?.end).toEqual({
      kind: "socket-close",
      code: 1009,
      reason: "",
    });
    expect(byKind(link, "server", Kind.WS_CLOSE)).toHaveLength(1);
    expectAlive(link, "server");
  });

  it("socket receive cap counts unfinished and untaken messages together across streams", async () => {
    const link = makeLink({ rawPeer: "client" });
    const bytes = encoder.encode(JSON.stringify(socketRequest));
    for (const id of [1, 3, 5]) link.inject("client", wire(Kind.REQ_HEAD, id, bytes));
    await link.clock.advance();
    for (const { stream } of ofType(link, "server", "request")) await stream.respond({ s: 101 });
    link.inject("client", wire(Kind.BODY, 1, chunk, EOM));
    await link.clock.advance();
    async function fill(id: number, chunks: number) {
      for (let offset = 0; offset < chunks; offset += 16) {
        for (let index = 0; index < Math.min(16, chunks - offset); index++) {
          link.inject("client", wire(Kind.BODY, id, chunk));
        }
        await link.clock.advance();
      }
    }
    await fill(3, SOCKET_MESSAGE_LIMIT / chunk.length - 1);
    await fill(5, SOCKET_MESSAGE_LIMIT / chunk.length);
    expect(link.server.stats().openStreams).toBe(3);
    link.inject("client", wire(Kind.BODY, 3, Uint8Array.of(1)));
    await link.clock.advance();
    expect(ofType(link, "server", "stream-end").map(({ stream, end }) => [stream.id, end])).toEqual(
      [[3, { kind: "socket-close", code: 1009, reason: "" }]],
    );
    link.inject("client", wire(Kind.BODY, 5, new Uint8Array(), EOM));
    await link.clock.advance();
    const delivered = ofType(link, "server", "message");
    expect(delivered.map(({ stream, message }) => [stream.id, message.length])).toEqual([
      [1, chunk.length],
      [5, SOCKET_MESSAGE_LIMIT],
    ]);
    for (const event of delivered) event.take();
    expectAlive(link, "server");
  });

  it("reclaims plaintext continuation credit when untaken socket messages reach the threshold", async () => {
    let writable = true;
    const link = makeLink({ rawPeer: "client", canSendData: () => writable });
    link.inject("client", wire(Kind.REQ_HEAD, 1, encoder.encode(JSON.stringify(socketRequest))));
    await link.clock.advance();
    await ofType(link, "server", "request")[0]!.stream.respond({ s: 101 });
    writable = false;
    for (let offset = 0; offset < STREAM_INITIAL_CREDIT; offset += chunk.length) {
      link.inject("client", wire(Kind.BODY, 1, chunk, EOM));
    }
    await link.clock.advance();
    writable = true;
    link.server.resumeWrites();
    await link.clock.advance();
    expect(byKind(link, "server", Kind.CREDIT).every(({ id }) => id === 0)).toBe(true);
    ofType(link, "server", "message")[0]!.take();
    await link.clock.advance();
    expect(byKind(link, "server", Kind.CREDIT).filter(({ id }) => id === 1)).toMatchObject([
      { value: STREAM_INITIAL_CREDIT },
    ]);
  });

  it("graceful WS_CLOSE follows queued BODY despite P0; RESET drops unsent BODY", async () => {
    let canSend = true;
    const link = makeLink({ canSendData: () => canSend });
    const first = await openSocket(link);
    canSend = false;
    const message = first.server.writeMessage("last message 🧪");
    const close = first.server.closeSocket(4404, "gone");
    const control = link.server.sendControl({ t: "require-changed", require: true });
    await link.clock.advance();
    expect(ofType(link, "client", "message")).toEqual([]);
    expect(ofType(link, "client", "stream-end")).toEqual([]);
    expect(ofType(link, "client", "control")).toEqual([]);
    canSend = true;
    link.server.resumeWrites();
    await Promise.all([message, close, control]);
    await link.clock.advance();
    expect(ofType(link, "client", "message")[0]?.message).toBe("last message 🧪");
    expect(ofType(link, "client", "stream-end")[0]?.end).toEqual({
      kind: "socket-close",
      code: 4404,
      reason: "gone",
    });
    expect(
      link.sent.filter(({ role, id }) => role === "server" && id === 1).map(({ kind }) => kind),
    ).toEqual([Kind.RES_HEAD, Kind.BODY, Kind.WS_CLOSE]);

    const second = await openSocket(link);
    canSend = false;
    const dropped = expect(second.server.writeMessage("discard")).rejects.toThrow();
    second.server.reset();
    await dropped;
    await link.clock.advance();
    expect(byKind(link, "server", Kind.RESET)).toEqual([]);
    canSend = true;
    link.server.resumeWrites();
    await link.clock.advance();
    expect(
      link.sent.filter(({ role, id }) => role === "server" && id === 3).map(({ kind }) => kind),
    ).toEqual([Kind.RES_HEAD, Kind.RESET]);
    expectAlive(link, "client");
  });

  it("channel rejects RPC and a second stream and accepts encrypted ping/pong", async () => {
    const link = makeLink({ channel: true });
    const ping: ControlMessage = { t: "ping", n: 42 };
    const pong: ControlMessage = { t: "pong", n: 42 };
    await link.server.sendControl(ping);
    await link.client.sendControl(pong);
    await openSocket(link);
    expect(ofType(link, "client", "control")[0]?.message).toEqual(ping);
    expect(ofType(link, "server", "control")[0]?.message).toEqual(pong);
    await expect(link.client.openStream(socketRequest)).rejects.toThrow();
    await expect(link.server.writeRpc("forbidden")).rejects.toThrow();
    await expect(link.client.sendControl({ t: "channel" })).rejects.toThrow();
    rawOpen(link, 3, true);
    await link.clock.advance();
    expect(ofType(link, "server", "session-close")[0]?.reason).toBe("protocol");
  });
});

describe("E3 writer and session credit", () => {
  it("closes at the 1 MiB urgent cap while the socket rejects all handoffs", async () => {
    const link = makeLink({ canSendData: () => false });
    const message = { t: "test", padding: "" };
    message.padding = "x".repeat(
      MAX_RECORD_DATA_BYTES - encoder.encode(JSON.stringify(message)).length,
    );
    const cap = 1024 * 1024;
    const fit = Math.floor(cap / MAX_RECORD_BYTES);
    const writes = Array.from({ length: fit }, () => link.server.sendControl(message));
    const outcomes = Promise.allSettled(writes);
    await link.clock.advance();
    expect(byKind(link, "server", Kind.CONTROL)).toEqual([]);
    expect(link.server.stats().pendingPlaintextBytes).toBe(fit * MAX_RECORD_BYTES);
    expectAlive(link, "server");
    await expect(link.server.sendControl(message)).rejects.toThrow();
    expect(ofType(link, "server", "session-close")[0]?.reason).toBe("overloaded");
    expect((await outcomes).every(({ status }) => status === "rejected")).toBe(true);
    expect(link.server.stats().pendingPlaintextBytes).toBe(0);
  });

  it("pauses both session and stream CREDIT until the local socket drains", async () => {
    let writable = true;
    const link = makeLink({ canSendData: () => writable });
    const { client, server } = await openHttp(link, false);
    writable = false;
    await client.writeBody(chunk);
    await link.clock.advance(10);
    server.consume(chunk.length);
    await link.clock.advance(10);
    expect(byKind(link, "server", Kind.CREDIT)).toEqual([]);
    writable = true;
    link.server.resumeWrites();
    await link.clock.advance();
    expect(byKind(link, "server", Kind.CREDIT).map(({ id }) => id)).toEqual([0, 1]);
  });

  it("rechecks the local buffer after sealing a CONTROL record", async () => {
    let writable = true;
    const transport = fakeTransport();
    const link = makeLink({
      canSendData: () => writable,
      transports: {
        client: fakeTransport(),
        server: {
          ...transport,
          async sendRecord(record) {
            const ciphertext = await transport.sendRecord(record);
            writable = false;
            return ciphertext;
          },
        },
      },
    });
    const sent = link.server.sendControl({ t: "test" });
    await link.clock.advance();
    expect(ofType(link, "client", "control")).toEqual([]);
    writable = true;
    link.server.resumeWrites();
    await sent;
    await link.clock.advance();
    expect(ofType(link, "client", "control").map(({ message }) => message.t)).toEqual(["test"]);
  });

  it("closes after 16 consecutive refused opens and clears the count on an accepted open", async () => {
    const link = makeLink({ rawPeer: "client" });
    let id = 1;
    const refuse = () => {
      link.inject("client", wire(Kind.REQ_HEAD, id, new Uint8Array(), FIN));
      id += 2;
    };
    for (let i = 0; i < 15; i++) refuse();
    rawOpen(link, id, true);
    id += 2;
    for (let i = 0; i < 15; i++) refuse();
    await link.clock.advance();
    expect(byKind(link, "server", Kind.RESET)).toHaveLength(30);
    expectAlive(link, "server");
    refuse();
    await link.clock.advance();
    expect(ofType(link, "server", "session-close")[0]?.reason).toBe("overloaded");
  });

  it("a 14 MB RPC message is admitted and the session stays", async () => {
    const link = makeLink();
    const image = "x".repeat(14_000_000);
    const written = link.client.writeRpc(image);
    expect(link.client.stats().rpcQueuedBytes).toBe(14_000_000);
    await link.clock.advance(3_000);
    await written;
    expect(ofType(link, "server", "rpc")[0]?.message).toBe(image);
    expect(byKind(link, "client", Kind.RPC).every(({ size }) => size <= 16_432)).toBe(true);
    expectAlive(link, "client");
  });

  it("the 4 MiB RPC bound makes inner writers wait in FIFO order and never closes either side", async () => {
    let canSend = false;
    const link = makeLink({ canSendData: () => canSend });
    const first = new Uint8Array(RPC_QUEUE_LIMIT);
    const serverWrites = [
      link.server.writeRpc(first),
      link.server.writeRpc("two"),
      link.server.writeRpc("three"),
    ];
    const clientWrites = [link.client.writeRpc(first), link.client.writeRpc("four")];
    expect(link.server.stats().rpcQueuedBytes).toBe(RPC_QUEUE_LIMIT);
    expect(link.client.stats().rpcQueuedBytes).toBe(RPC_QUEUE_LIMIT);
    await link.clock.advance(500);
    expect(byKind(link, "server", Kind.RPC)).toEqual([]);
    expect(link.server.stats().rpcQueuedBytes).toBe(RPC_QUEUE_LIMIT);
    expectAlive(link, "server");
    canSend = true;
    link.server.resumeWrites();
    await link.clock.advance(2_000);
    await Promise.all([...serverWrites, ...clientWrites]);
    expect(
      ofType(link, "client", "rpc").map(({ message }) =>
        typeof message === "string" ? message : message.length,
      ),
    ).toEqual([RPC_QUEUE_LIMIT, "two", "three"]);
    expect(
      ofType(link, "server", "rpc").map(({ message }) =>
        typeof message === "string" ? message : message.length,
      ),
    ).toEqual([RPC_QUEUE_LIMIT, "four"]);
    expectAlive(link, "client");
  });

  it("with bufferedAmount undefined, the client sends but gates on ciphertext bytes; writer source never mentions it", async () => {
    const link = makeLink({
      drop: (role, record) => role === "server" && record.kind === Kind.CREDIT,
    });
    const write = expect(link.client.writeRpc(new Uint8Array(1024 * 1024))).rejects.toThrow();
    await link.clock.advance(100);
    const records = byKind(link, "client", Kind.RPC);
    const sent = records.reduce((total, record) => total + record.size, 0);
    expect(sent).toBe(link.client.stats().inFlight);
    expect(sent + 16_432).toBeGreaterThan(INITIAL_SESSION_WINDOW);
    expect(sent).toBeLessThanOrEqual(INITIAL_SESSION_WINDOW);
    expect(records).toHaveLength(Math.floor(INITIAL_SESSION_WINDOW / 16_432));
    const p0 = link.client.sendControl({ t: "pinned", deviceId: "test" });
    await link.clock.advance();
    await p0;
    expect(ofType(link, "server", "control")).toHaveLength(1);
    expect(link.client.stats().inFlight).toBe(sent);
    const files = ["streams.ts", "stream-protocol.ts", "stream-window.ts"];
    for (const file of files) {
      expect(NodeFS.readFileSync(new URL(file, import.meta.url), "utf8")).not.toContain(
        "bufferedAmount",
      );
    }
    link.client.close();
    await write;
  });

  it("returns exact session ciphertext credit at threshold or after 10 ms, whichever is first", async () => {
    const link = makeLink();
    await link.client.writeRpc("short");
    await link.clock.advance(9);
    expect(byKind(link, "server", Kind.CREDIT)).toEqual([]);
    await link.clock.advance(1);
    expect(byKind(link, "server", Kind.CREDIT)[0]).toMatchObject({ at: 10, id: 0, value: 48 });
    const recordsToThreshold = Math.ceil(SESSION_CREDIT_THRESHOLD / 16_432);
    await link.client.writeRpc(new Uint8Array(recordsToThreshold * chunk.length));
    await link.clock.advance();
    expect(byKind(link, "server", Kind.CREDIT)[1]).toMatchObject({
      at: 10,
      id: 0,
      value: recordsToThreshold * 16_432,
    });
    expect(link.client.stats().inFlight).toBe(0);
  });

  it("a peer that never returns session credit closes the session at 30 seconds", async () => {
    const link = makeLink({ rawPeer: "server" });
    await link.client.writeRpc("blocked");
    await link.clock.advance(29_999);
    expectAlive(link, "client");
    await link.clock.advance(1);
    expect(ofType(link, "client", "session-close")[0]?.reason).toBe("stalled");
  });

  it("a one-byte trickle of session CREDIT does not restart the stall deadline", async () => {
    const link = makeLink({ rawPeer: "server" });
    await link.client.writeRpc(chunk);
    await link.clock.advance(29_000);
    link.inject("server", wire(Kind.CREDIT, 0, creditData(1)));
    await link.clock.advance(999);
    expectAlive(link, "client");
    await link.clock.advance(1);
    expect(ofType(link, "client", "session-close")[0]?.reason).toBe("stalled");
  });

  it("16 KiB of cumulative session credit restarts the stall deadline", async () => {
    const link = makeLink({ rawPeer: "server" });
    await link.client.writeRpc(chunk);
    await link.clock.advance(25_000);
    link.inject("server", wire(Kind.CREDIT, 0, creditData(8192)));
    await link.clock.advance(4_000);
    link.inject("server", wire(Kind.CREDIT, 0, creditData(8192)));
    await link.clock.advance(29_999);
    expectAlive(link, "client");
    await link.clock.advance(1);
    expect(ofType(link, "client", "session-close")[0]?.reason).toBe("stalled");
  });

  it("controller treats a backwards clock reading as zero elapsed", async () => {
    const clock = new FakeClock();
    let offset = 0;
    const window = new SessionWindow(
      { now: () => clock.now() + offset, schedule: clock.schedule },
      () => {},
      () => {},
    );
    window.sent(48);
    offset = -1_000;
    expect(window.acknowledge(48)).toBe(true);
    offset = 0;
    window.sent(48);
    window.sent(48);
    await clock.advance(100);
    expect(window.acknowledge(96)).toBe(true);
    await clock.advance(150);
    expect(window.size).toBe(INITIAL_SESSION_WINDOW);
    window.close();
  });

  it("session CREDIT can partially acknowledge the oldest ciphertext and then cross record boundaries", async () => {
    const link = makeLink({ rawPeer: "server" });
    await link.client.writeRpc("one");
    link.inject("server", wire(Kind.CREDIT, 0, creditData(47)));
    await link.clock.advance();
    expect(link.client.stats().inFlight).toBe(1);
    await link.client.writeRpc("two");
    expect(link.client.stats().inFlight).toBe(49);
    link.inject("server", wire(Kind.CREDIT, 0, creditData(49)));
    await link.clock.advance();
    expect(link.client.stats().inFlight).toBe(0);
    expectAlive(link, "client");
  });

  it.each([0, 49, 2 ** 24 + 1])(
    "malformed session credit %i, including a credit making inFlight negative, closes",
    async (increment) => {
      const link = makeLink({ rawPeer: "server" });
      await link.client.writeRpc("x");
      expect(link.client.stats().inFlight).toBe(48);
      link.inject("server", wire(Kind.CREDIT, 0, creditData(increment)));
      await link.clock.advance();
      expect(ofType(link, "client", "session-close")[0]?.reason).toBe("protocol");
    },
  );

  it("W grows on a fast fake link and halves when the link delay climbs", async () => {
    const link = makeLink();
    const fast = link.server.writeRpc(new Uint8Array(1024 * 1024));
    await link.clock.advance(100);
    await fast;
    expect(link.server.stats().window).toBe(INITIAL_SESSION_WINDOW * 2);
    link.delay.client = 160;
    link.delay.server = 160;
    const slow = link.server.writeRpc(new Uint8Array(1024 * 1024));
    await link.clock.advance(450);
    expect(link.server.stats().window).toBeLessThan(INITIAL_SESSION_WINDOW * 2);
    await link.clock.advance(4_000);
    await slow;
    expect(link.server.stats().window).toBeGreaterThanOrEqual(64 * 1024);
  });

  it("a delta queued behind a 50 MiB download through a 2 Mbit/s buffering link is sent within one second", async () => {
    const link = makeLink();
    link.rate.server = 250;
    link.delay.server = 15;
    link.delay.client = 15;
    const client = await link.client.openStream({ ...request, m: "GET" }, { fin: true });
    await link.clock.advance(15);
    const server = ofType(link, "server", "request")[0]!.stream;
    let read = 0;
    link.onEvent.client = (event) => {
      if (event.type !== "body") return;
      read += event.bytes.length;
      client.consume(event.bytes.length);
      return false;
    };
    const bytes = 50 * 1024 * 1024;
    const transfer = (async () => {
      await server.respond({ s: 200 });
      for (let offset = 0; offset < bytes; offset += chunk.length) {
        await server.writeBody(chunk, offset + chunk.length === bytes);
      }
    })();
    await link.clock.advance(1_750);
    expect(read).toBeGreaterThan(0);
    expect(link.bufferedBytes.server).toBeGreaterThan(chunk.length);
    const enqueued = link.clock.now();
    const delta = link.server.writeRpc("delta");
    await link.clock.advance(1_000);
    await delta;
    const sent = byKind(link, "server", Kind.RPC)[0]!;
    expect(sent.at - enqueued).toBeLessThanOrEqual(1_000);
    expect(sent.arrives - enqueued).toBeLessThanOrEqual(1_000);
    expect(ofType(link, "client", "rpc")[0]?.message).toBe("delta");
    await link.clock.advance(237_250);
    await transfer;
    expect(read).toBe(bytes);
    expectAlive(link, "client");
    expectAlive(link, "server");
  });

  it("keeps RPC order across a large message; P0 CONTROL and P1 HEAD pass between fragments", async () => {
    let firstRpc = true;
    const link = makeLink({
      drop(role, record) {
        if (role === "server" && record.kind === Kind.RPC && firstRpc) {
          firstRpc = false;
          void link.server.sendControl({ t: "require-changed", require: true });
          void ofType(link, "server", "request")[0]!.stream.respond({ s: 204 }, true);
        }
        return false;
      },
    });
    await openHttp(link);
    const large = "x".repeat(chunk.length * 12);
    const queued = [link.server.writeRpc(large), link.server.writeRpc("after")];
    await link.clock.advance(100);
    await Promise.all(queued);
    const records = link.sent.filter(({ role, kind }) => role === "server" && kind !== Kind.CREDIT);
    expect(records.slice(0, 4).map(({ kind }) => kind)).toEqual([
      Kind.RPC,
      Kind.CONTROL,
      Kind.RES_HEAD,
      Kind.RPC,
    ]);
    expect(ofType(link, "client", "rpc").map(({ message }) => message)).toEqual([large, "after"]);
  });

  it("P3 sends one BODY per stream per round and gates both streams against the shared window", async () => {
    let canSend = true;
    const link = makeLink({ canSendData: () => canSend });
    const first = await openSocket(link);
    const second = await openSocket(link);
    canSend = false;
    const bytes = new Uint8Array(chunk.length * 8);
    const writes = [first.server.writeMessage(bytes), second.server.writeMessage(bytes)];
    await link.clock.advance(20);
    canSend = true;
    link.server.resumeWrites();
    await link.clock.advance(200);
    await Promise.all(writes);
    expect(byKind(link, "server", Kind.BODY).map(({ id }) => id)).toEqual(
      Array.from({ length: 16 }, (_, index) => (index % 2 === 0 ? 1 : 3)),
    );
  });

  it("memory bounds: oversize local RPC fails only its write and receive bursts are bounded before crypto", async () => {
    const link = makeLink();
    await expect(link.client.writeRpc(new Uint8Array(16 * 1024 * 1024 + 1))).rejects.toThrow(
      /size limit/,
    );
    expect(link.client.stats().rpcQueuedBytes).toBe(0);
    await link.client.writeRpc("still working");
    await link.clock.advance();
    expect(ofType(link, "server", "rpc")[0]?.message).toBe("still working");
    const flood = pack(wire(Kind.RPC, 0, chunk));
    for (let bytes = 0; bytes <= 8 * 1024 * 1024; bytes += flood.length) {
      link.server.receiveCiphertext(flood);
    }
    expect(ofType(link, "server", "session-close")[0]?.reason).toBe("overloaded");
    expect(link.server.stats()).toMatchObject({ rpcQueuedBytes: 0, inFlight: 0, openStreams: 0 });
  });
});

describe("E3 record validation and crypto", () => {
  it.each([
    ["RPC stream ID", wire(Kind.RPC, 1, chunk, FIN)],
    ["CONTROL stream ID", wire(Kind.CONTROL, 1, new Uint8Array(), FIN)],
    ["CONTROL without FIN", wire(Kind.CONTROL, 0)],
    ["BODY stream ID zero", wire(Kind.BODY, 0)],
    ["CREDIT with a flag", wire(Kind.CREDIT, 0, creditData(1), FIN)],
    ["client DEFLATE", wire(Kind.RPC, 0, chunk, DEFLATE | FIN)],
    ["RPC EOM", wire(Kind.RPC, 0, chunk, EOM)],
  ] as const)("%s is a session protocol error", async (_name, record) => {
    const link = makeLink({ rawPeer: "client" });
    link.inject("client", record);
    await link.clock.advance();
    expect(ofType(link, "server", "session-close")[0]?.reason).toBe("protocol");
  });

  it("RPC TEXT and DEFLATE bits must remain consistent across fragments", async () => {
    const link = makeLink({ rawPeer: "server" });
    link.inject("server", wire(Kind.RPC, 0, Uint8Array.of(1), TEXT | DEFLATE));
    link.inject("server", wire(Kind.RPC, 0, Uint8Array.of(2), TEXT | FIN));
    await link.clock.advance();
    expect(ofType(link, "client", "rpc")).toEqual([]);
    expect(ofType(link, "client", "session-close")[0]?.reason).toBe("protocol");
  });

  it("RPC reassembly over 16 MiB on the server is a session protocol error", async () => {
    const link = makeLink({ rawPeer: "client" });
    for (let offset = 0; offset < 16 * 1024 * 1024; offset += 16 * chunk.length) {
      for (let index = 0; index < 16; index++) link.inject("client", wire(Kind.RPC, 0, chunk));
      await link.clock.advance();
    }
    expectAlive(link, "server");
    link.inject("client", wire(Kind.RPC, 0, Uint8Array.of(1), FIN));
    await link.clock.advance();
    expect(ofType(link, "server", "rpc")).toEqual([]);
    expect(ofType(link, "server", "session-close")[0]?.reason).toBe("protocol");
  });

  it("server-to-client raw DEFLATE uses the bounded adapter and preserves text or binary delivery", async () => {
    const link = makeLink({
      inflateRpc(bytes, limit) {
        expect(limit).toBe(128 * 1024 * 1024);
        return NodeZlib.inflateRawSync(bytes, { maxOutputLength: limit });
      },
    });
    const text = "é".repeat(1_000);
    const original = encoder.encode(text);
    const data = NodeZlib.deflateRawSync(original);
    await expect(
      link.client.writeRpc(data, { text: true, uncompressedBytes: original.length }),
    ).rejects.toThrow();
    await link.server.writeRpc(data, { text: true, uncompressedBytes: original.length });
    await link.server.writeRpc(data, { text: false, uncompressedBytes: original.length });
    await link.clock.advance(20);
    expect(ofType(link, "client", "rpc")[0]?.message).toBe(text);
    expect(Array.from(ofType(link, "client", "rpc")[1]!.message as Uint8Array)).toEqual(
      Array.from(original),
    );
  });

  it("nonce taken at encryption; seeded asynchronous cipher delays keep both directions in order", async () => {
    const clock = new FakeClock();
    const counters: number[] = [];
    let seed = 42;
    const delayed: NoisePrimitives = {
      ...node,
      async importAeadKey(raw) {
        const key = await node.importAeadKey(raw);
        return {
          ...key,
          async seal(nonce, aad, plaintext) {
            counters.push(new DataView(nonce.buffer, nonce.byteOffset).getUint32(8));
            seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
            await new Promise<void>((resolve) => clock.schedule(seed % 13, resolve));
            return key.seal(nonce, aad, plaintext);
          },
        };
      },
    };
    const forward = new Uint8Array(32).fill(19);
    const reverse = new Uint8Array(32).fill(97);
    const link = makeLink({
      clock,
      transports: {
        client: await createTransport(delayed, forward, reverse),
        server: await createTransport(node, reverse, forward),
      },
    });
    const messages = Array.from({ length: 40 }, (_, index) => String(index));
    const writes = messages.map((message) => link.client.writeRpc(message));
    expect(counters).toEqual([]);
    await clock.advance(1_000);
    await Promise.all(writes);
    expect(counters).toEqual(Array.from({ length: 40 }, (_, index) => index));
    expect(ofType(link, "server", "rpc").map(({ message }) => message)).toEqual(messages);
    expectAlive(link, "client");
    expectAlive(link, "server");
  });

  it("cipher failure closes the session, discards queued writes and sends no later records", async () => {
    const link = makeLink({
      transports: { client: fakeTransport({ failSeal: true }), server: fakeTransport() },
    });
    const writes = [link.client.writeRpc("first"), link.client.writeRpc("after")];
    const settled = Promise.allSettled(writes);
    await link.clock.advance();
    expect((await settled).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    expect(ofType(link, "client", "session-close")[0]?.reason).toBe("transport");
    expect(ofType(link, "server", "rpc")).toEqual([]);
  });

  it("both roles exchange RPC, CONTROL, a request and a response over real Node Noise transport", async () => {
    const prologue = sshCodeNoisePrologue("XX", "test-environment");
    const mac = new NoiseIdentity(node, new Uint8Array(32).fill(41));
    const phone = new NoiseIdentity(node, new Uint8Array(32).fill(17));
    const client = createNoiseHandshake(node, {
      role: "initiator",
      pattern: "XX",
      prologue,
      identity: phone,
      expectedRemoteStaticKey: mac.publicKey(),
    });
    const server = createNoiseHandshake(node, {
      role: "responder",
      pattern: "XX",
      prologue,
      identity: mac,
    });
    await server.readMessage(await client.writeMessage());
    await client.readMessage(await server.writeMessage());
    await server.readMessage(await client.writeMessage());
    const [a, b] = await Promise.all([client.finish(), server.finish()]);
    if (a.state !== "ready" || b.state !== "ready") throw new Error("Expected pinned handshake");
    const link = makeLink({
      transports: { client: a.result.transport, server: b.result.transport },
    });
    await link.server.sendControl({
      t: "ready",
      v: 1,
      vmax: 1,
      deviceId: "test",
      require: true,
      mixed: false,
    });
    await link.client.sendControl({ t: "pinned", deviceId: "test" });
    const streams = await openHttp(link, false);
    await streams.client.writeBody(encoder.encode("request"), true);
    await link.clock.advance();
    await streams.server.respond({ s: 200 });
    await streams.server.writeBody(encoder.encode("response"), true);
    const writes = [link.client.writeRpc("ping"), link.server.writeRpc(Uint8Array.of(1, 2, 3))];
    await link.clock.advance(20);
    await Promise.all(writes);
    const decoder = new TextDecoder();
    expect(decoder.decode(ofType(link, "server", "body")[0]?.bytes)).toBe("request");
    expect(decoder.decode(ofType(link, "client", "body")[0]?.bytes)).toBe("response");
    expect(ofType(link, "client", "response")[0]?.head.s).toBe(200);
    expect(ofType(link, "server", "rpc")[0]?.message).toBe("ping");
    expect(ofType(link, "client", "rpc")[0]?.message).toEqual(Uint8Array.of(1, 2, 3));
    expect(ofType(link, "client", "control")[0]?.message.t).toBe("ready");
    expect(ofType(link, "server", "control")[0]?.message.t).toBe("pinned");
    expect(link.server.stats().openStreams).toBe(0);
    expect(link.client.stats().openStreams).toBe(0);
    link.client.close();
    link.server.close();
  });
});

describe("E3 crossing records", () => {
  it("returns credit in both directions while socket messages exceed their starting BODY windows", async () => {
    const link = makeLink();
    const { client, server } = await openSocket(link);
    const up = new Uint8Array(1024 * 1024).fill(17);
    const down = new Uint8Array(1024 * 1024).fill(97);
    const writes = [client.writeMessage(up), server.writeMessage(down)];
    await link.clock.advance(500);
    await Promise.all(writes);
    const serverMessage = ofType(link, "server", "message")[0]?.message;
    const clientMessage = ofType(link, "client", "message")[0]?.message;
    expect(serverMessage).toBeInstanceOf(Uint8Array);
    expect(clientMessage).toBeInstanceOf(Uint8Array);
    expect((serverMessage as Uint8Array).every((byte) => byte === 17)).toBe(true);
    expect((clientMessage as Uint8Array).every((byte) => byte === 97)).toBe(true);
    expect(serverMessage).toHaveLength(up.length);
    expect(clientMessage).toHaveLength(down.length);
  });

  it("BODY after request FIN and BODY before response HEAD each reset only their stream", async () => {
    const receiver = makeLink({ rawPeer: "client" });
    rawOpen(receiver, 1, true);
    receiver.inject("client", wire(Kind.BODY, 1, chunk));
    await receiver.clock.advance();
    expect(byKind(receiver, "server", Kind.RESET).at(-1)?.value).toBe(3);
    expectAlive(receiver, "server");

    const requester = makeLink({ rawPeer: "server" });
    await requester.client.openStream(request, { fin: true });
    await requester.clock.advance();
    requester.inject("server", wire(Kind.BODY, 1, chunk));
    await requester.clock.advance();
    expect(byKind(requester, "client", Kind.RESET).at(-1)?.value).toBe(3);
    expectAlive(requester, "client");
  });

  it("receiving a tampered Node ciphertext closes and never delivers plaintext", async () => {
    const forward = new Uint8Array(32).fill(19);
    const reverse = new Uint8Array(32).fill(97);
    const link = makeLink({
      transports: {
        client: await createTransport(node, forward, reverse),
        server: await createTransport(node, reverse, forward),
      },
      changeCiphertext(from, bytes) {
        if (from !== "client") return bytes;
        const copy = Uint8Array.from(bytes);
        const last = copy.length - 1;
        copy[last] = copy[last]! ^ 1;
        return copy;
      },
    });
    await link.client.writeRpc("drop me");
    await link.clock.advance();
    expect(ofType(link, "server", "rpc")).toEqual([]);
    expect(ofType(link, "server", "session-close")[0]?.reason).toBe("transport");
  });
});

describe("E3 per-stream ordering while the socket is busy", () => {
  it("incoming BODY cannot queue fresh CREDIT ahead of a ready graceful WS_CLOSE", async () => {
    const link = makeLink();
    const { client, server } = await openSocket(link);
    link.handoffDelay.server = 5;
    const control = link.server.sendControl({ t: "require-changed", require: true });
    await link.clock.advance();
    const close = server.closeSocket(1000);
    await client.writeMessage("crossing close");
    await link.clock.advance(20);
    await Promise.all([control, close]);
    const records = link.sent.filter(({ id, role }) => id === server.id && role === "server");
    expect(records.map(({ kind }) => kind)).toEqual([Kind.RES_HEAD, Kind.WS_CLOSE]);
  });

  it("server finishes while per-stream CREDIT and RESET are in flight; both arrive late and are dropped", async () => {
    const link = makeLink();
    const { client, server } = await openHttp(link);
    await server.respond({ s: 200 });
    await server.writeBody(chunk);
    await link.clock.advance();
    link.delay.client = 100;
    client.consume(chunk.length);
    const at = link.clock.now();
    await link.clock.advance(10);
    link.inject("client", wire(Kind.RESET, client.id, Uint8Array.of(1)));
    await link.clock.advance();
    expect(
      byKind(link, "client", Kind.CREDIT).some(
        ({ id, arrives }) => id === client.id && arrives > at,
      ),
    ).toBe(true);
    await server.writeBody(Uint8Array.of(2), true);
    await link.clock.advance(100);
    expect(ofType(link, "server", "stream-end").map(({ end }) => end)).toEqual([
      { kind: "complete" },
    ]);
    expect(byKind(link, "server", Kind.RESET)).toEqual([]);
    expectAlive(link, "client");
    expectAlive(link, "server");
  });

  it("a CREDIT queued behind an eligible BODY does not jump that BODY", async () => {
    let gate = true;
    const link = makeLink({ canSendData: () => gate });
    const { client, server } = await openHttp(link, false);
    await server.respond({ s: 200 });
    gate = false;
    const download = server.writeBody(chunk);
    await client.writeBody(chunk);
    await link.clock.advance();
    server.consume(chunk.length);
    await link.clock.advance(20);
    expect(
      link.sent
        .filter(({ id, role }) => id === server.id && role === "server")
        .map(({ kind }) => kind),
    ).toEqual([Kind.RES_HEAD]);
    gate = true;
    link.server.resumeWrites();
    await download;
    await link.clock.advance();
    expect(
      link.sent
        .filter(({ id, role }) => id === server.id && role === "server")
        .map(({ kind }) => kind),
    ).toEqual([Kind.RES_HEAD, Kind.BODY, Kind.CREDIT]);
  });

  it("expands stream receive window to 1 MiB for large responses, coalesces CREDIT frames, and supports multi-record writeBody", async () => {
    const link = makeLink();
    const { client, server } = await openHttp(link);
    link.delay.server = 15;
    link.delay.client = 15;
    const total = 2 * 1024 * 1024;
    let read = 0;
    link.onEvent.client = (event) => {
      if (event.type !== "body") return;
      read += event.bytes.length;
      client.consume(event.bytes.length);
      return false;
    };
    await server.respond({ s: 200, h: [["content-length", String(total)]] });
    // Send two 1 MiB multi-record chunks via writeBody without manual 16 KiB slicing.
    const oneMiB = new Uint8Array(1024 * 1024).fill(7);
    const send = (async () => {
      await server.writeBody(oneMiB, false);
      await server.writeBody(oneMiB, true);
    })();
    await link.clock.advance(500);
    await send;
    expect(read).toBe(total);
    const streamCredits = byKind(link, "client", Kind.CREDIT).filter(({ id }) => id === client.id);
    // First stream credit expands window from 256 KiB to 1 MiB; subsequent credits are coalesced.
    expect(streamCredits[0]?.value).toBe(STREAM_MAX_CREDIT - STREAM_INITIAL_CREDIT);
    // Without coalescing, 2 MiB sent 128 per-stream CREDIT frames; with coalescing, <= 20.
    expect(streamCredits.length).toBeLessThanOrEqual(20);
    const sessionCredits = byKind(link, "client", Kind.CREDIT).filter(({ id }) => id === 0);
    expect(sessionCredits.length).toBeLessThanOrEqual(30);
    expectAlive(link, "client");
    expectAlive(link, "server");
  });

  it("stays backward-compatible with an older RN 464 peer (128 KiB window, fixed 256 KiB stream credit)", async () => {
    // Legacy client: sends 7x16 KiB (115 KiB < 128 KiB initial window) upload burst, never expands
    // download credit beyond 256 KiB, and expects server session credit without stalling on 10 ms ACK.
    const link = makeLink({ rawPeer: "client" });
    rawOpen(link, 1, false);
    for (let i = 0; i < 7; i++) {
      link.inject("client", wire(Kind.BODY, 1, chunk, i === 6 ? FIN : 0));
    }
    await link.clock.advance();
    const serverReq = ofType(link, "server", "request")[0]!;
    expect(ofType(link, "server", "body")).toHaveLength(7);
    // Server must immediately return session credit before the 10 ms timer so RN 464's 128 KiB
    // initial upload window never stalls.
    expect(byKind(link, "server", Kind.CREDIT).some(({ id, at }) => id === 0 && at === 0)).toBe(
      true,
    );

    // Server responds with a 512 KiB download; legacy client never sends expansion credit, only
    // consumes 16 KiB chunks up to its 256 KiB window.
    await serverReq.stream.respond({ s: 200, h: [["content-length", String(512 * 1024)]] });
    const payload = new Uint8Array(512 * 1024).fill(9);
    const sending = serverReq.stream.writeBody(payload, true);
    await link.clock.advance();
    // Server respects legacy peer's 256 KiB initial stream credit without overrunning it.
    const firstWave = byKind(link, "server", Kind.BODY);
    expect(firstWave.length).toBe(STREAM_INITIAL_CREDIT / chunk.length);
    // Legacy peer acks session + stream credit for the first 256 KiB.
    const firstWaveBytes = firstWave.reduce((sum, r) => sum + r.size, 0);
    link.inject("client", wire(Kind.CREDIT, 0, creditData(firstWaveBytes)));
    link.inject("client", wire(Kind.CREDIT, 1, creditData(STREAM_INITIAL_CREDIT)));
    await link.clock.advance();
    await sending;
    expect(byKind(link, "server", Kind.BODY)).toHaveLength((512 * 1024) / chunk.length);
    expectAlive(link, "server");
  });

  it("copyBytes returns an unaliased Uint8Array copy even for Node Buffer inputs", () => {
    const source = Buffer.from([1, 2, 3, 4, 5, 6]);
    const whole = copyBytes(source);
    const slice = copyBytes(source, 1, 4);
    source.fill(0);
    expect(Array.from(whole)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(Array.from(slice)).toEqual([2, 3, 4]);
    expect(Buffer.isBuffer(whole)).toBe(false);
    expect(Buffer.isBuffer(slice)).toBe(false);
  });
});

describe("upload window", () => {
  /** Megabits per second an upload reaches when the server takes every byte at once. */
  async function uploadSpeed(mbit: number, roundTrip: number, megabytes: number) {
    const link = makeLink();
    link.rate.client = link.rate.server = (mbit * 1e6) / 8 / 1000;
    link.delay.client = link.delay.server = roundTrip / 2;
    link.onEvent.server = (event) => {
      if (event.type !== "body") return true;
      ofType(link, "server", "request")[0]!.stream.consume(event.bytes.length);
      return false;
    };
    const opening = link.client.openStream(request);
    await link.clock.advance(roundTrip);
    const stream = await opening;
    const bytes = megabytes * 1024 * 1024;
    const start = link.clock.now();
    const upload = { done: false };
    const sending = stream.writeBody(new Uint8Array(bytes), true).then(() => {
      upload.done = true;
    });
    while (!upload.done) await link.clock.advance(20);
    await sending;
    const credit = byKind(link, "server", Kind.CREDIT)
      .filter(({ id }) => id === stream.id)
      .reduce((sum, { value }) => sum + (value ?? 0), 0);
    return {
      speed: (bytes * 8) / (link.clock.now() - start) / 1000,
      widened: STREAM_INITIAL_CREDIT + credit > bytes + STREAM_INITIAL_CREDIT,
    };
  }

  it("grows when a fast link is held back by its round trip", async () => {
    const { speed, widened } = await uploadSpeed(300, 80, 16);
    expect(widened).toBe(true);
    expect(speed).toBeGreaterThan(70);
  });

  it("stays small on a link that is already full, so messages do not queue behind it", async () => {
    expect((await uploadSpeed(20, 60, 8)).widened).toBe(false);
    expect((await uploadSpeed(5, 60, 3)).widened).toBe(false);
  });
});
