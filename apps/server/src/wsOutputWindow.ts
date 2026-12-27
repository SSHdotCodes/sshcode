import { ORCHESTRATION_V2_WS_METHODS, WS_METHODS } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { RpcServer } from "effect/rpc";

// Progressive search sends names, text matches and the final ranking in order.
// Waiting for an acknowledgment between them costs up to two extra round trips.
// Like terminal output, let small replies travel together within a bounded window.
const terminalStreams: ReadonlySet<string> = new Set([
  WS_METHODS.terminalAttach,
  WS_METHODS.terminalObserve,
  WS_METHODS.subscribeTerminalEvents,
]);
const searchStreams: ReadonlySet<string> = new Set([
  ORCHESTRATION_V2_WS_METHODS.searchThreadsStream,
  ORCHESTRATION_V2_WS_METHODS.searchThreadStream,
]);

const MAX_PENDING_CHUNKS = 8;
const MAX_PENDING_BYTES = 64 * 1024;
const isFull = (sizes: number[]) =>
  sizes.length >= MAX_PENDING_CHUNKS ||
  sizes.reduce((total, size) => total + size, 0) >= MAX_PENDING_BYTES;

export function withOutputWindow(
  protocol: RpcServer.Protocol["Service"],
): RpcServer.Protocol["Service"] {
  const windows = new Map<string, number[]>();
  // On a fast line the next result can crowd out the first paint. Time the
  // first ordinary stream acknowledgment once per connection. Keep normal
  // pacing if the round trip already fits in about two frames.
  const timing = new Map<number, { key: string; start: bigint } | "fast" | "slow">();
  let receive: Parameters<RpcServer.Protocol["Service"]["run"]>[0];
  return {
    ...protocol,
    run: (write) => {
      receive = write;
      return protocol.run((clientId, message) =>
        Effect.suspend(() => {
          if (
            message._tag === "Request" &&
            (terminalStreams.has(message.tag) ||
              (searchStreams.has(message.tag) && timing.get(clientId) !== "fast"))
          ) {
            const key = `${clientId}:${message.id}`;
            if (!windows.has(key)) windows.set(key, []);
          } else if (message._tag === "Ack") {
            const key = `${clientId}:${message.requestId}`;
            const sample = timing.get(clientId);
            if (typeof sample === "object" && sample.key === key) {
              return Effect.flatMap(Clock.monotonicTimeNanos, (now) => {
                timing.set(clientId, now - sample.start < 32_000_000n ? "fast" : "slow");
                return write(clientId, message);
              });
            }
            const window = windows.get(key);
            if (window) {
              const wasFull = isFull(window);
              window.shift();
              if (!wasFull || isFull(window)) return Effect.void;
            }
          }
          return write(clientId, message);
        }),
      );
    },
    send: (clientId, response, transferables) =>
      Effect.suspend(() => {
        const send = protocol.send(clientId, response, transferables);
        if (response._tag === "Exit") {
          windows.delete(`${clientId}:${response.requestId}`);
        } else if (response._tag === "Chunk") {
          const key = `${clientId}:${response.requestId}`;
          const window = windows.get(key);
          if (!window && !timing.has(clientId)) {
            return Effect.flatMap(Clock.monotonicTimeNanos, (start) => {
              timing.set(clientId, { key, start });
              return send;
            });
          }
          if (window) {
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            const size = Buffer.byteLength(JSON.stringify(response));
            window.push(size);
            if (!isFull(window)) {
              return send.pipe(
                Effect.andThen(() =>
                  receive(clientId, {
                    _tag: "Ack",
                    requestId: response.requestId,
                  }),
                ),
              );
            }
          }
        }
        return send;
      }),
  };
}
