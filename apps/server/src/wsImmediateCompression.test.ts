// @effect-diagnostics nodeBuiltinImport:off -- Real sockets on both ends.
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { NodeWS } from "@effect/platform-node/NodeSocket";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { ImmediateCompressionWebSocket, mainSocketOptions } from "./wsImmediateCompression.ts";

interface Pair {
  readonly sender: NodeWS.WebSocket;
  readonly client: NodeWS.WebSocket;
  /** Bytes the server handed to the network so far. */
  readonly bytesSent: () => number;
  /** The next `count` messages the client gets. */
  readonly receive: (count: number) => Effect.Effect<ReadonlyArray<string | Buffer>>;
}

const connect = (
  WebSocket: typeof NodeWS.WebSocket,
  perMessageDeflate: NodeWS.PerMessageDeflateOptions | true = true,
  maxPayload: number = mainSocketOptions.maxPayload,
) =>
  Effect.acquireRelease(
    Effect.callback<Pair & { readonly close: Effect.Effect<void> }>((resume) => {
      const server = new NodeWS.WebSocketServer({
        ...mainSocketOptions,
        maxPayload,
        port: 0,
        host: "127.0.0.1",
        perMessageDeflate,
        WebSocket,
      });
      server.once("listening", () => {
        const { port } = server.address() as NodeNet.AddressInfo;
        const client = new NodeWS.WebSocket(`ws://127.0.0.1:${port}`);
        const received: Array<string | Buffer> = [];
        let notify = () => {};
        client.on("message", (data: Buffer, isBinary: boolean) => {
          received.push(isBinary ? data : data.toString());
          notify();
        });
        server.once("connection", (sender: NodeWS.WebSocket, request: NodeHttp.IncomingMessage) => {
          resume(
            Effect.succeed({
              sender,
              client,
              bytesSent: () => request.socket.bytesWritten,
              receive: (count) =>
                Effect.callback((done) => {
                  notify = () => {
                    if (received.length < count) return;
                    notify = () => {};
                    done(Effect.succeed(received.splice(0, count)));
                  };
                  notify();
                }),
              close: Effect.callback<void>((closed) => {
                client.terminate();
                sender.terminate();
                server.close(() => closed(Effect.void));
              }),
            }),
          );
        });
      });
    }),
    ({ close }) => close,
  );

/** Updates as a busy server sends them: alike, but never the same. */
const update = (index: number, words = 150) =>
  JSON.stringify({
    _tag: "Chunk",
    requestId: String(index % 7),
    values: [
      {
        kind: "event",
        sequence: 90_000 + index,
        threadId: `thread:${index % 5}`,
        text: `é ${"some streamed words ".repeat(words)}${index} 🙂`,
      },
    ],
  });

it.live("sends a message and those behind it without waiting for the event loop", () =>
  Effect.gen(function* () {
    const { sender, bytesSent, receive } = yield* connect(ImmediateCompressionWebSocket);
    const before = bytesSent();
    const sizes = [];
    for (let index = 0; index < 5; index += 1) {
      sender.send(update(index));
      sizes.push(bytesSent());
    }
    // Every message left before the next one was handed over.
    assert.isAbove(sizes[0]!, before);
    for (let index = 1; index < 5; index += 1) assert.isAbove(sizes[index]!, sizes[index - 1]!);
    assert.deepEqual(
      yield* receive(5),
      [0, 1, 2, 3, 4].map((index) => update(index)),
    );
  }).pipe(Effect.scoped),
);

it.live("a message from a client is there in the round of the event loop its bytes came in", () =>
  Effect.gen(function* () {
    const { sender, client } = yield* connect(ImmediateCompressionWebSocket);
    const socket = (sender as unknown as { readonly _socket: NodeNet.Socket })._socket;
    let roundIsOver = false;
    socket.prependListener("data", () => {
      roundIsOver = false;
      setImmediate(() => {
        roundIsOver = true;
      });
    });
    const late = yield* Effect.callback<ReadonlyArray<boolean>>((resume) => {
      const seen: Array<boolean> = [];
      sender.on("message", () => {
        seen.push(roundIsOver);
        if (seen.length === 5) resume(Effect.succeed(seen));
        else client.send(update(seen.length));
      });
      if (client.readyState === NodeWS.WebSocket.OPEN) client.send(update(0));
      else client.once("open", () => client.send(update(0)));
    });
    assert.deepEqual(late, [false, false, false, false, false]);
  }).pipe(Effect.scoped),
);

const windows: ReadonlyArray<[string, NodeWS.PerMessageDeflateOptions | true]> = [
  ["as browsers ask for it", true],
  ["with a small window", { serverMaxWindowBits: 9, clientMaxWindowBits: 9 }],
  [
    "without a shared window",
    { serverNoContextTakeover: true, clientNoContextTakeover: true, threshold: 0 },
  ],
];

it.live.each(windows)("what a client sends arrives whole and in order, %s", ([, options]) =>
  Effect.gen(function* () {
    const { sender, client } = yield* connect(ImmediateCompressionWebSocket, options);
    const messages = Array.from({ length: 300 }, (_, index): string | Buffer => {
      if (index % 41 === 0) return "";
      // Long only once unpacked, long already as it comes, and more than a thread hands back at once.
      if (index % 29 === 0) return update(index, 20_000);
      if (index % 31 === 0) return NodeCrypto.randomBytes(40_000 + index * 3_000);
      if (index % 13 === 0) return NodeCrypto.randomBytes(index * 40);
      return update(index, index % 11);
    });
    if (client.readyState !== NodeWS.WebSocket.OPEN) {
      yield* Effect.callback<void>((resume) => {
        client.once("open", () => resume(Effect.void));
      });
    }
    const received = yield* Effect.callback<ReadonlyArray<string | Buffer>>((resume) => {
      const all: Array<string | Buffer> = [];
      sender.on("message", (data: Buffer, isBinary: boolean) => {
        all.push(isBinary ? data : data.toString());
        if (all.length === messages.length) resume(Effect.succeed(all));
      });
      for (const [index, message] of messages.entries()) {
        if (index % 7 === 3) {
          // As browsers send long messages: in several pieces, cut anywhere.
          const data = Buffer.from(message);
          const binary = typeof message !== "string";
          client.send(data.subarray(0, data.length / 3), { binary, fin: false });
          client.send(data.subarray(data.length / 3, data.length / 2), { binary, fin: false });
          client.send(data.subarray(data.length / 2), { binary, fin: true });
        } else {
          client.send(message, { compress: index % 17 !== 5 });
        }
      }
    });
    assert.deepEqual(received, messages);
  }).pipe(Effect.scoped),
);

it.live.each([
  ["damaged", 1007, () => Buffer.from([0xc1, 0x83, 0, 0, 0, 0, 0xff, 0xff, 0xff])],
  ["longer than allowed", 1009, () => Buffer.alloc(101 * 1024 * 1024)],
] as const)("a %s message ends the connection as ws does itself", ([kind, code, message]) =>
  Effect.gen(function* () {
    const codes = [];
    for (const WebSocket of [NodeWS.WebSocket, ImmediateCompressionWebSocket]) {
      codes.push(
        yield* Effect.gen(function* () {
          const { sender, client } = yield* connect(WebSocket);
          return yield* Effect.callback<number>((resume) => {
            sender.on("error", () => {});
            client.on("error", () => {});
            client.once("close", (closed: number) => resume(Effect.succeed(closed)));
            const send = () => {
              client.send(update(0));
              if (kind === "damaged") {
                const { _socket: socket } = client as unknown as { _socket: NodeNet.Socket };
                client.send(update(1), () => socket.write(message()));
              } else client.send(message());
            };
            if (client.readyState === NodeWS.WebSocket.OPEN) send();
            else client.once("open", send);
          });
        }).pipe(Effect.scoped),
      );
    }
    assert.deepEqual(codes, [code, code]);
  }),
);

it.live.each(windows)("every message arrives whole and in order, %s", ([, options]) =>
  Effect.gen(function* () {
    const { sender, receive } = yield* connect(ImmediateCompressionWebSocket, options);
    const messages = Array.from({ length: 300 }, (_, index): string | Buffer => {
      if (index % 41 === 0) return "";
      // Past what is compressed at once, so a thread takes these and the next ones wait.
      if (index % 29 === 0) return update(index, 9_000);
      if (index % 13 === 0) return NodeCrypto.randomBytes(index * 40);
      return update(index, index % 11);
    });
    for (const [index, message] of messages.entries()) {
      sender.send(message);
      if (index % 50 === 0) yield* Effect.sleep(1);
    }
    assert.deepEqual(yield* receive(messages.length), messages);
  }).pipe(Effect.scoped),
);

it.live("twenty thousand messages behind a snapshot all arrive", () =>
  Effect.gen(function* () {
    const { sender, receive } = yield* connect(ImmediateCompressionWebSocket);
    const messages = [update(0, 60_000), ...Array.from({ length: 20_000 }, (_, i) => `${i}`)];
    for (const message of messages) sender.send(message);
    assert.deepEqual(yield* receive(messages.length), messages);
  }).pipe(Effect.scoped),
);

it.live("sends as few bytes as ws does itself", () =>
  Effect.gen(function* () {
    const bytes = (WebSocket: typeof NodeWS.WebSocket) =>
      Effect.gen(function* () {
        const { sender, bytesSent, receive } = yield* connect(WebSocket);
        const before = bytesSent();
        for (let index = 0; index < 200; index += 1) sender.send(update(index));
        yield* receive(200);
        return bytesSent() - before;
      }).pipe(Effect.scoped);
    const own = yield* bytes(NodeWS.WebSocket);
    assert.isAtMost(yield* bytes(ImmediateCompressionWebSocket), own * 1.05);
  }),
);

it.live("a change to a sent buffer does not reach later messages", () =>
  Effect.gen(function* () {
    const { sender, receive } = yield* connect(ImmediateCompressionWebSocket);
    const shared = Buffer.from(update(1));
    sender.send(shared);
    const [first] = yield* receive(1);
    assert.equal(String(first), update(1));
    shared.fill(0);
    sender.send(update(2));
    assert.deepEqual(yield* receive(1), [update(2)]);
  }).pipe(Effect.scoped),
);

it.live("a client that sends pings and never reads the answers does not fill the memory", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { sender, client } = yield* connect(ImmediateCompressionWebSocket);
      const wire = (socket: NodeWS.WebSocket) =>
        (socket as unknown as { readonly _socket: NodeNet.Socket | null })._socket;
      const pings = 200_000;
      const waiting = yield* Effect.callback<number>((resume) => {
        let seen = 0;
        let most = 0;
        const done = () => resume(Effect.succeed(most));
        sender.on("ping", () => {
          seen += 1;
          most = Math.max(most, wire(sender)?.writableLength ?? 0);
          if (seen === pings) done();
        });
        // Ending the connection is a fine answer too.
        sender.once("close", done);
        client.on("error", () => {});
        client.once("open", () => {
          wire(client)?.pause();
          // 125 bytes each, the most a ping can carry.
          const ping = Buffer.concat([Buffer.from([0x89, 0xfd, 0, 0, 0, 0]), Buffer.alloc(125)]);
          wire(client)?.write(Buffer.alloc(ping.length * pings, ping));
        });
      });
      assert.isBelow(waiting, 1024 * 1024);
    }),
  ),
);

it.live(
  "a hostile compressed message honors the socket limit, closes with 1009 even with prior context, and is never re-inflated by ws",
  () =>
    Effect.gen(function* () {
      // 1. Over-limit message that references the previous message's dictionary must close with
      //    1009 (not 1007 from ws's empty fallback window) and never hand the bomb to ws to inflate again.
      const { sender, client } = yield* connect(ImmediateCompressionWebSocket);
      const deflate = (
        sender as unknown as {
          readonly _extensions?: Readonly<Record<string, { _maxPayload?: number }>>;
        }
      )._extensions?.["permessage-deflate"];
      const fallbackSizes: Array<number> = [];
      const proto = Object.getPrototypeOf(deflate) as {
        _decompress: (data: Buffer, fin: boolean, cb: unknown) => void;
      };
      const originalProtoDecompress = proto._decompress;
      proto._decompress = function (data: Buffer, fin: boolean, cb: unknown) {
        fallbackSizes.push(data.length);
        return originalProtoDecompress.call(this, data, fin, cb);
      };
      try {
        const closed = yield* Effect.callback<number>((resume) => {
          sender.on("error", () => {});
          client.on("error", () => {});
          client.once("close", (code: number) => resume(Effect.succeed(code)));
          const send = () => {
            // Distinct 16 KB seed so the second message references it through the shared window.
            const seed = Array.from({ length: 1_000 }, (_, i) => `word${i}`).join(" ");
            client.send(seed);
            client.send(Buffer.from(seed.repeat(Math.ceil((101 * 1024 * 1024) / seed.length))));
          };
          if (client.readyState === NodeWS.WebSocket.OPEN) send();
          else client.once("open", send);
        });
        assert.equal(closed, 1009);
        assert.isNotEmpty(fallbackSizes);
        assert.isTrue(fallbackSizes.every((size) => size <= 16));
      } finally {
        proto._decompress = originalProtoDecompress;
      }

      // 2. A socket with a smaller maxPayload stops inflating at that limit, not at 100 MB.
      const small = yield* connect(ImmediateCompressionWebSocket, true, 64 * 1024);
      const smallDeflate = (
        small.sender as unknown as {
          readonly _extensions: Readonly<
            Record<
              string,
              {
                decompress: (
                  piece: Buffer,
                  fin: boolean,
                  cb: (err: Error | null, data?: Buffer) => void,
                ) => void;
              }
            >
          >;
        }
      )._extensions["permessage-deflate"]!;
      const deliveredLengths: Array<number> = [];
      const wrappedDecompress = smallDeflate.decompress;
      smallDeflate.decompress = (piece, fin, cb) =>
        wrappedDecompress(piece, fin, (err, data) => {
          if (err === null && data) deliveredLengths.push(data.length);
          cb(err, data);
        });
      const smallClosed = yield* Effect.callback<number>((resume) => {
        small.sender.on("error", () => {});
        small.client.on("error", () => {});
        small.client.once("close", (code: number) => resume(Effect.succeed(code)));
        const send = () => small.client.send(Buffer.alloc(2 * 1024 * 1024, 0x61));
        if (small.client.readyState === NodeWS.WebSocket.OPEN) send();
        else small.client.once("open", send);
      });
      assert.equal(smallClosed, 1009);
      assert.deepEqual(deliveredLengths, []);
    }).pipe(Effect.scoped),
);
