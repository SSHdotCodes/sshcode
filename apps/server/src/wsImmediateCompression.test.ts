// @effect-diagnostics nodeBuiltinImport:off -- Real sockets on both ends.
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { NodeWS } from "@effect/platform-node/NodeSocket";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { ImmediateCompressionWebSocket } from "./wsImmediateCompression.ts";

interface Pair {
  readonly sender: NodeWS.WebSocket;
  /** Bytes the server handed to the network so far. */
  readonly bytesSent: () => number;
  /** The next `count` messages the client gets. */
  readonly receive: (count: number) => Effect.Effect<ReadonlyArray<string | Buffer>>;
}

const connect = (
  WebSocket: typeof NodeWS.WebSocket,
  perMessageDeflate: NodeWS.PerMessageDeflateOptions | true = true,
) =>
  Effect.acquireRelease(
    Effect.callback<Pair & { readonly close: Effect.Effect<void> }>((resume) => {
      const server = new NodeWS.WebSocketServer({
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

it.live.each<[string, NodeWS.PerMessageDeflateOptions | true]>([
  ["as browsers ask for it", true],
  ["with a small window", { serverMaxWindowBits: 9 }],
  ["without a shared window", { serverNoContextTakeover: true, threshold: 0 }],
])("every message arrives whole and in order, %s", ([, options]) =>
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
