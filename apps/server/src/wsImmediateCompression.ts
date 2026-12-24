/**
 * Compresses WebSocket messages at once instead of in zlib's threads.
 *
 * `ws` hands each message to those threads twice, and sends the next one only when both answers
 * are back. An answer waits until the main thread comes round to it: 50 to 100 ms on a busy
 * server, for every message in front of the one a person waits for. Compressing a few KB right
 * here takes no longer than handing them over.
 *
 * What is sent stays permessage-deflate with a shared window: a message may refer to the text
 * just before it. `ws` keeps one compressor per connection for that. Here each message gets its
 * own, with that text as its dictionary, so any of them can still be compressed in a thread.
 *
 * @module wsImmediateCompression
 */
import * as NodeZlib from "node:zlib";

import { NodeWS } from "@effect/platform-node/NodeSocket";

/** A chat's snapshot can be megabytes. Those go to a thread. */
const AT_ONCE_BYTES = 32 * 1024;
/** `ws` sends what waited from within the callback, so a long line would be one deep stack. */
const MAX_NESTED = 50;
/** Ends every message a sync flush closes; the protocol leaves it out. */
const FLUSH_TAIL_BYTES = 4;

/** The part of `ws`'s PerMessageDeflate this replaces, and what it needs to know. */
interface MessageDeflate {
  readonly params: {
    readonly server_max_window_bits?: number;
    readonly server_no_context_takeover?: boolean;
  };
  compress: (
    message: Buffer | string,
    fin: boolean,
    callback: (error: Error | null, compressed?: Buffer) => void,
  ) => void;
}

const compressAtOnce = (deflate: MessageDeflate, terminate: () => void) => {
  const { server_max_window_bits, server_no_context_takeover } = deflate.params;
  const windowBits = server_max_window_bits ?? NodeZlib.constants.Z_DEFAULT_WINDOWBITS;
  const windowBytes = server_no_context_takeover === true ? 0 : 2 ** windowBits;
  let sent = Buffer.alloc(0);
  let nested = 0;
  deflate.compress = (message, fin, callback) => {
    const data = typeof message === "string" ? Buffer.from(message) : message;
    const options: NodeZlib.ZlibOptions = {
      windowBits,
      finishFlush: NodeZlib.constants.Z_SYNC_FLUSH,
      ...(sent.length === 0 ? {} : { dictionary: sent }),
    };
    if (windowBytes > 0) {
      // Always a copy: a view would keep a whole snapshot in memory, or see its sender change it.
      const before = Math.max(0, Math.min(sent.length, windowBytes - data.length));
      sent = Buffer.concat([
        sent.subarray(sent.length - before),
        data.subarray(Math.max(0, data.length - windowBytes)),
      ]);
    }
    const finish = (error: Error | null, compressed?: Buffer) => {
      if (error !== null || compressed === undefined) {
        // `ws` looks at the socket, not at the error: without this it would send nothing as text.
        terminate();
        return callback(error);
      }
      callback(null, fin ? compressed.subarray(0, -FLUSH_TAIL_BYTES) : compressed);
    };
    if (data.length > AT_ONCE_BYTES || nested >= MAX_NESTED) {
      NodeZlib.deflateRaw(data, options, finish);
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

type SendData = Parameters<NodeWS.WebSocket["send"]>[0];
type SendOptions = Parameters<NodeWS.WebSocket["send"]>[1];
type SendCallback = (error?: Error) => void;

/** For the `WebSocket` option of a `WebSocketServer` that has `perMessageDeflate` on. */
export class ImmediateCompressionWebSocket extends NodeWS.WebSocket {
  #prepared = false;

  override send(data: SendData, callback?: SendCallback): void;
  override send(data: SendData, options: SendOptions, callback?: SendCallback): void;
  override send(data: SendData, options?: SendOptions | SendCallback, callback?: SendCallback) {
    if (!this.#prepared) {
      this.#prepared = true;
      // Set by the server once the client's offer is accepted. If a later `ws` keeps it elsewhere,
      // messages are compressed its own way.
      const { _extensions: extensions } = this as unknown as {
        readonly _extensions?: Readonly<Record<string, MessageDeflate>>;
      };
      const deflate = extensions?.["permessage-deflate"];
      if (deflate !== undefined) compressAtOnce(deflate, () => this.terminate());
    }
    if (typeof options === "function") super.send(data, options);
    else super.send(data, options ?? {}, callback);
  }
}
