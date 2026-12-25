/**
 * Compresses and unpacks WebSocket messages at once instead of in zlib's threads.
 *
 * `ws` hands each message to those threads twice, and goes on to the next one only when both
 * answers are back. An answer waits until the main thread comes round to it: 50 to 100 ms on a
 * busy server, for every message in front of the one a person waits for, and once more for
 * everything that person sends. Doing a few KB right here takes no longer than handing them over.
 *
 * What is sent stays permessage-deflate with a shared window: a message may refer to the text
 * just before it. `ws` keeps one zlib stream per connection and direction for that. Here each
 * message gets its own, with that text as its dictionary, so any of them can still go to a thread.
 *
 * @module wsImmediateCompression
 */
import * as NodeZlib from "node:zlib";

import { NodeWS } from "@effect/platform-node/NodeSocket";

import { pieceSize } from "./compressInOnePiece.ts";

/** A chat's snapshot can be megabytes. Those go to a thread. */
const AT_ONCE_BYTES = 32 * 1024;
/** Unpacked, a message can be a thousand times as long. More than this goes to a thread too. */
const UNPACKED_AT_ONCE_BYTES = 256 * 1024;
/** The most a client may send in one message, unpacked. The limit `ws` has by itself. */
const MAX_MESSAGE_BYTES = 100 * 1024 * 1024;
/** Largest output chunk zlib allocates upfront when inflating a large message. */
const MAX_INFLATE_CHUNK_BYTES = 4 * 1024 * 1024;
/** `ws` sends what waited from within the callback, so a long line would be one deep stack. */
const MAX_NESTED = 50;
/** Ends every message a sync flush closes; the protocol leaves it out. */
const FLUSH_TAIL = Buffer.from([0x00, 0x00, 0xff, 0xff]);
/** Tiny triggers so ws emits its own 1007/1009 errors without re-inflating hostile payloads. */
const CORRUPT_PACKED = Buffer.from([0xff, 0xff, 0xff]);
const TWO_BYTES_PACKED = NodeZlib.deflateRawSync(Buffer.from("xx"), {
  finishFlush: NodeZlib.constants.Z_SYNC_FLUSH,
}).subarray(0, -FLUSH_TAIL.length);
const NOTHING = Buffer.alloc(0);

type Finish = (error: Error | null, data?: Buffer) => void;

/** The part of `ws`'s PerMessageDeflate this replaces, and what it needs to know. */
interface MessageDeflate {
  _maxPayload?: number;
  readonly params: {
    readonly server_max_window_bits?: number;
    readonly server_no_context_takeover?: boolean;
    readonly client_max_window_bits?: number;
    readonly client_no_context_takeover?: boolean;
  };
  compress: (message: Buffer | string, fin: boolean, callback: Finish) => void;
  decompress: (piece: Buffer, fin: boolean, callback: Finish) => void;
}

/**
 * The last `bytes` of a connection's text in one direction. Always a copy: a view would keep a
 * whole snapshot in memory, or see its sender change it.
 */
const lastText = (before: Buffer, message: Buffer, bytes: number) => {
  if (bytes === 0) return NOTHING;
  const kept = Math.max(0, Math.min(before.length, bytes - message.length));
  return Buffer.concat([
    before.subarray(before.length - kept),
    message.subarray(Math.max(0, message.length - bytes)),
  ]);
};

const compressAtOnce = (deflate: MessageDeflate, terminate: () => void) => {
  const { server_max_window_bits, server_no_context_takeover } = deflate.params;
  const windowBits = server_max_window_bits ?? NodeZlib.constants.Z_DEFAULT_WINDOWBITS;
  const windowBytes = server_no_context_takeover === true ? 0 : 2 ** windowBits;
  let sent = NOTHING;
  let nested = 0;
  deflate.compress = (message, fin, callback) => {
    const data = typeof message === "string" ? Buffer.from(message) : message;
    const options: NodeZlib.ZlibOptions = {
      windowBits,
      finishFlush: NodeZlib.constants.Z_SYNC_FLUSH,
      ...(sent.length === 0 ? {} : { dictionary: sent }),
    };
    sent = lastText(sent, data, windowBytes);
    const finish: Finish = (error, compressed) => {
      if (error !== null || compressed === undefined) {
        // `ws` looks at the socket, not at the error: without this it would send nothing as text.
        terminate();
        return callback(error);
      }
      callback(null, fin ? compressed.subarray(0, -FLUSH_TAIL.length) : compressed);
    };
    if (data.length > AT_ONCE_BYTES || nested >= MAX_NESTED) {
      NodeZlib.deflateRaw(data, { ...options, chunkSize: pieceSize(data.length) }, finish);
      return;
    }
    nested += 1;
    try {
      let compressed: Buffer | undefined;
      let failure: Error | null = null;
      try {
        compressed = NodeZlib.deflateRawSync(data, options);
      } catch (error) {
        failure = error as Error;
      }
      finish(failure, compressed);
    } finally {
      nested -= 1;
    }
  };
};

/** Goes through what a client sent the way `ws` asks for it: piece by piece, one at a time. */
const unpackAtOnce = (deflate: MessageDeflate) => {
  const unpackAsWsDoes = deflate.decompress.bind(deflate);
  const windowBits =
    typeof deflate.params.client_max_window_bits === "number"
      ? Math.max(9, deflate.params.client_max_window_bits)
      : NodeZlib.constants.Z_DEFAULT_WINDOWBITS;
  const windowBytes = deflate.params.client_no_context_takeover === true ? 0 : 2 ** windowBits;
  const failAsWs = (error: unknown, packed: Buffer, callback: Finish) => {
    const tooLarge = (error as NodeJS.ErrnoException | null)?.code === "ERR_BUFFER_TOO_LARGE";
    if (!tooLarge) return unpackAsWsDoes(CORRUPT_PACKED, true, callback);
    const previousLimit = deflate._maxPayload;
    if (typeof previousLimit !== "number") {
      return unpackAsWsDoes(packed.subarray(0, -FLUSH_TAIL.length), true, callback);
    }
    deflate._maxPayload = 1;
    unpackAsWsDoes(TWO_BYTES_PACKED, true, (wsError, data) => {
      deflate._maxPayload = previousLimit;
      callback(wsError, data);
    });
  };
  let received = NOTHING;
  let pieces: Array<Buffer> = [];
  deflate.decompress = (piece, fin, callback) => {
    pieces.push(piece);
    // `ws` reads on from within the callback and must have returned from here by then.
    if (!fin) return queueMicrotask(() => callback(null, NOTHING));
    const packed = Buffer.concat([...pieces, FLUSH_TAIL]);
    pieces = [];
    const limit =
      typeof deflate._maxPayload === "number" && deflate._maxPayload > 0
        ? deflate._maxPayload
        : MAX_MESSAGE_BYTES;
    const options: NodeZlib.ZlibOptions = {
      windowBits,
      finishFlush: NodeZlib.constants.Z_SYNC_FLUSH,
      ...(received.length === 0 ? {} : { dictionary: received }),
    };
    const finish = (message: Buffer) => {
      received = lastText(received, message, windowBytes);
      callback(null, message);
    };
    if (packed.length <= AT_ONCE_BYTES) {
      try {
        const message = NodeZlib.inflateRawSync(packed, {
          ...options,
          maxOutputLength: Math.min(limit, UNPACKED_AT_ONCE_BYTES),
        });
        return queueMicrotask(() => finish(message));
      } catch (error) {
        if (
          limit <= UNPACKED_AT_ONCE_BYTES ||
          (error as NodeJS.ErrnoException | null)?.code !== "ERR_BUFFER_TOO_LARGE"
        ) {
          return queueMicrotask(() => failAsWs(error, packed, callback));
        }
        // Bigger than the inline cap but still within the socket's limit: inflate in a thread.
      }
    }
    NodeZlib.inflateRaw(
      packed,
      {
        ...options,
        // Cap chunk size so a large corrupt payload never upfront-allocates MAX_MESSAGE_BYTES.
        chunkSize: Math.min(
          limit,
          MAX_INFLATE_CHUNK_BYTES,
          Math.max(UNPACKED_AT_ONCE_BYTES, packed.length * 2),
        ),
        maxOutputLength: limit,
      },
      (error, message) => {
        if (error === null) return finish(message);
        failAsWs(error, packed, callback);
      },
    );
  };
};

/** Where `ws` puts a connection's compression, and what it calls before it reads a message. */
interface Internals {
  readonly _extensions?: Readonly<Record<string, MessageDeflate>>;
  readonly setSocket: (...args: Array<unknown>) => void;
}
const internals = (socket: NodeWS.WebSocket) => socket as unknown as Internals;

/**
 * For the `WebSocket` option of a `WebSocketServer` that has `perMessageDeflate` on. If a later
 * `ws` works differently inside, messages are compressed and unpacked its own way.
 */
export class ImmediateCompressionWebSocket extends NodeWS.WebSocket {
  protected setSocket(...args: Array<unknown>) {
    const deflate = internals(this)._extensions?.["permessage-deflate"];
    if (deflate !== undefined) {
      compressAtOnce(deflate, () => this.terminate());
      unpackAtOnce(deflate);
    }
    internals(NodeWS.WebSocket.prototype).setSocket.apply(this, args);
  }
}

/** How the main server's WebSockets are set up. */
export const mainSocketOptions = {
  // Negotiate permessage-deflate with clients that offer it; clients that don't still get
  // uncompressed frames on their connection. Context takeover stays enabled (ws default) so the
  // compression window is shared across frames. That also makes small frames cheap to compress,
  // so no size threshold is set (ws only honors `threshold` when context takeover is disabled).
  perMessageDeflate: true,
  WebSocket: ImmediateCompressionWebSocket,
  maxPayload: MAX_MESSAGE_BYTES,
  // `ws` hangs up on a client that leaves this many answers to its pings unread. Its own limit is
  // 60, and that many can arrive at once when the server was busy.
  maxPendingAutoPongs: 1_000,
};
