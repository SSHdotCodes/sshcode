import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Socket from "effect/socket/Socket";

import { E2E_PHONE_ORIGIN } from "../enrollment.ts";
import { RPC_QUEUE_LIMIT, rpcByteLimit } from "../stream-protocol.ts";
import {
  startE2eClient,
  type E2eClientEvent,
  type E2eClientOptions,
  type E2eOutcome,
  type E2eWireSocket,
} from "./socket.ts";

type WireEventType = "open" | "message" | "close" | "error";
type WireListener = (event: { readonly data?: unknown }) => void;

/** The part of a standard WebSocket (browser, React Native, Node) the E2E wire uses. */
export interface StandardWebSocket {
  binaryType: string;
  addEventListener(type: WireEventType, listener: WireListener): void;
  removeEventListener(type: WireEventType, listener: WireListener): void;
  send(data: Uint8Array<ArrayBuffer>): void;
  close(): void;
}

/** React Native's WebSocket constructor; its third argument's headers reach both native modules. */
export type ReactNativeWebSocketConstructor = new (
  url: string,
  protocols: undefined,
  options: { readonly headers: { readonly origin: string } },
) => StandardWebSocket;

/**
 * A phone's E2E socket (main sessions and enrollment both open through `openSocket`). It always
 * sends the phone `Origin`: on Android React Native would otherwise add `https://<host>`, which
 * the server refuses for phones (A-E10a ruling 2).
 */
export function phoneWireSocket(
  WebSocketImpl: ReactNativeWebSocketConstructor,
  url: string,
): E2eWireSocket {
  return wireFromWebSocket(
    new WebSocketImpl(url, undefined, { headers: { origin: E2E_PHONE_ORIGIN } }),
  );
}

/**
 * The physical socket under the E2E state machine. Binary frames arrive as bytes, text as
 * strings (which the state machine refuses). Flow control is the E3 session window, so this
 * never reads `bufferedAmount` (A-E8.3).
 */
export function wireFromWebSocket(ws: StandardWebSocket): E2eWireSocket {
  ws.binaryType = "arraybuffer";
  return {
    listen(events) {
      const onMessage: WireListener = ({ data }) => {
        if (typeof data === "string") events.message(data);
        else if (data instanceof ArrayBuffer) events.message(new Uint8Array(data));
        else if (ArrayBuffer.isView(data)) {
          events.message(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        } else events.error();
      };
      const { open, close, error } = events;
      ws.addEventListener("open", open);
      ws.addEventListener("message", onMessage);
      ws.addEventListener("close", close);
      ws.addEventListener("error", error);
      return () => {
        ws.removeEventListener("open", open);
        ws.removeEventListener("message", onMessage);
        ws.removeEventListener("close", close);
        ws.removeEventListener("error", error);
      };
    },
    send: (bytes) => ws.send(bytes as Uint8Array<ArrayBuffer>),
    close: () => ws.close(),
  };
}

export interface E2eRpcSocketOptions extends Omit<E2eClientOptions, "onEvent" | "inflateRpc"> {
  /** Required: the server compresses RPC messages of 1 KiB or more in the record layer (§5.4). */
  readonly inflateRpc: NonNullable<E2eClientOptions["inflateRpc"]>;
  /** Everything but RPC: `open` (with the stream handle), device and require changes, streams. */
  readonly onEvent?: (event: Exclude<E2eClientEvent, { readonly type: "rpc" }>) => void;
  /** Runs once per connection, before the Effect socket sees its close. */
  readonly onEnd?: (outcome: E2eOutcome) => void;
  /** Defaults to none: each handshake phase has its own 10 s limit and enrollment its deadline. */
  readonly openTimeout?: Duration.Input;
}

type Listener = (event: Socket.WebSocketEvent) => void;

const RPC_MESSAGE_LIMIT = rpcByteLimit("client", false);
const utf8 = new TextEncoder();

/** The message's encoded size, or a throw when it is above the client cap (A-E3.5). */
function rpcSize(data: string | Uint8Array): number {
  // UTF-8 is at most 3 bytes per UTF-16 unit: encode only when the bound could be crossed.
  const size =
    typeof data !== "string"
      ? data.length
      : data.length * 3 > RPC_MESSAGE_LIMIT
        ? utf8.encode(data).length
        : data.length;
  if (size > RPC_MESSAGE_LIMIT) throw new RangeError("RPC message exceeds size limit");
  return size;
}

interface E2eWebSocket extends Socket.WebSocketLike {
  /**
   * Queues one RPC message, waiting first while this connection's queued RPC bytes are at the
   * session's bound (A-E3.5). Fails for an oversize message (that write only) or a closed session.
   */
  readonly admit: (data: string | Uint8Array) => Promise<void>;
}

/**
 * One E2E connection shaped as the WebSocket `Socket.fromWebSocket` drives. It reports `open`
 * only after the Mac's authenticated `ready` and the committed `pinned` (§4.4), so RPC
 * `onConnect` never runs for a refused device. Messages are whole logical RPC messages, text
 * as strings, already inflated: plain JSON serialization, no socket compression.
 */
function e2eWebSocket(options: E2eRpcSocketOptions): E2eWebSocket {
  const listeners = new Map<string, Map<Listener, boolean>>();
  let readyState = 0;
  let writeRpc: ((message: string | Uint8Array) => Promise<void>) | undefined;
  let closeCode = 1000;
  // Bytes handed to the session and not yet sent; writes wait while this is at the bound.
  let queued = 0;
  const drained = new Set<() => void>();
  const wakeWriters = () => {
    const waiting = [...drained];
    drained.clear();
    for (const wake of waiting) wake();
  };
  const queue = (data: string | Uint8Array, size: number) => {
    if (!writeRpc) throw new Error("E2E session is not open");
    queued += size;
    // A delivery fails only when the session ends, which reports its own outcome.
    void writeRpc(data)
      .catch(() => undefined)
      .finally(() => {
        queued -= size;
        wakeWriters();
      });
  };

  const dispatch = (type: string, event: Socket.WebSocketEvent) => {
    // Deleting the current entry while iterating a Map is safe.
    for (const [listener, once] of listeners.get(type) ?? []) {
      if (once) listeners.get(type)?.delete(listener);
      listener(event);
    }
  };

  const { onEvent, onEnd, openTimeout: _openTimeout, ...clientOptions } = options;
  const client = startE2eClient({
    ...clientOptions,
    onEvent: (event) => {
      if (event.type === "rpc") {
        dispatch("message", { type: "message", data: event.message });
        return;
      }
      if (event.type === "open") {
        writeRpc = event.session.writeRpc;
        readyState = 1;
        onEvent?.(event);
        dispatch("open", { type: "open" });
        return;
      }
      onEvent?.(event);
    },
  });
  void client.done.then((outcome) => {
    readyState = 3;
    writeRpc = undefined;
    wakeWriters();
    onEnd?.(outcome);
    dispatch("close", {
      type: "close",
      // Never an authenticated reason: the owner reads `onEnd` (§5.6).
      code: outcome.state === "stopped" ? closeCode : 1006,
      reason: "",
    });
  });

  return {
    get readyState() {
      return readyState;
    },
    addEventListener(type, listener, config) {
      let forType = listeners.get(type);
      if (!forType) listeners.set(type, (forType = new Map()));
      forType.set(listener, config?.once === true);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    // Only writes issued before open arrive here (the Effect writer's open latch); later ones
    // go through `admit`. A throw fails that write alone.
    send(data) {
      queue(data as string | Uint8Array, rpcSize(data as string | Uint8Array));
    },
    async admit(data) {
      const size = rpcSize(data);
      while (queued >= RPC_QUEUE_LIMIT && writeRpc) {
        await new Promise<void>((resolve) => drained.add(resolve));
      }
      queue(data, size);
    },
    close(code) {
      if (readyState >= 2) return;
      readyState = 2;
      if (code !== undefined) closeCode = code;
      client.close();
    },
  };
}

/**
 * An Effect `Socket` for `RpcClient.layerProtocolSocket`, one E2E connection per reader. The
 * reader is `Socket.fromWebSocket`'s; the writer waits on the session's RPC bound once open
 * (A-E3.5), and an oversize message fails that write with `SocketWriteError`.
 */
export const makeE2eRpcSocket = (options: E2eRpcSocketOptions) =>
  Effect.gen(function* () {
    let current: E2eWebSocket | undefined;
    const base = yield* Socket.fromWebSocket(
      Effect.acquireRelease(
        Effect.sync(() => (current = e2eWebSocket(options))),
        (ws) => Effect.sync(() => ws.close(1000)),
      ),
      { openTimeout: options.openTimeout ?? Duration.infinity },
    );
    return Socket.make({
      reader: base.reader,
      writer: Effect.map(base.writer, (opening) => {
        const write = (chunk: Uint8Array | string | Socket.CloseEvent) =>
          Effect.suspend(() => {
            const ws = current;
            // Before open (and for close) the base writer waits on its open latch.
            if (Socket.isCloseEvent(chunk) || ws === undefined || ws.readyState !== 1) {
              return opening.write(chunk);
            }
            return Effect.tryPromise({
              try: () => ws.admit(chunk),
              catch: (cause) =>
                new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) }),
            });
          });
        return {
          write,
          writeAll: (chunks: readonly [Uint8Array | string, ...Array<Uint8Array | string>]) =>
            Effect.forEach(chunks, write, { discard: true }),
        };
      }),
    });
  });
