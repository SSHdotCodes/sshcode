/**
 * Compression for WebSocket clients that cannot negotiate permessage-deflate.
 *
 * React Native's iOS WebSocket (SocketRocket) offers no extensions, so the
 * phone would get every message uncompressed: a long chat's snapshot is
 * megabytes, which a weak cellular link cannot deliver before the client's
 * liveness timeout. Clients opt into raw deflate on the /ws URL. The chunked
 * variant splits large compressed messages so iOS can observe receive progress.
 * Messages below {@link MIN_COMPRESSED_MESSAGE_LENGTH} stay text, since
 * compressing a ping or a token delta saves nothing.
 *
 * @module wsMessageCompression
 */
import {
  WS_MESSAGE_COMPRESSION_DEFLATE_RAW,
  WS_MESSAGE_FRAMING_QUERY_PARAM,
  WS_MESSAGE_FRAMING_CHUNKS_V1,
  WS_MESSAGE_COMPRESSION_QUERY_PARAM,
  WS_MESSAGE_CHUNK_MAGIC,
  WS_MESSAGE_CHUNK_HEADER_BYTES,
  WS_MESSAGE_CHUNK_BYTES,
} from "@t3tools/contracts";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import { RpcSerialization } from "effect/rpc";
import * as NodeZlib from "node:zlib";

import { pieceSize } from "./compressInOnePiece.ts";
import {
  isLargeSnapshotChunk,
  layerSharedUpdatesJson,
  sharedUpdatesJson,
} from "./wsSharedEncoding.ts";

export const MIN_COMPRESSED_MESSAGE_LENGTH = 1024;

const DEFER_SNAPSHOT_CHARS = 128 * 1024;

// For every connection together: when many come back at once, each waiting snapshot would hold
// megabytes, and zlib shares its four threads with files and name lookups.
const compressing = Semaphore.makeUnsafe(2);

const deflated = (
  json: RpcSerialization.RpcSerialization["Service"],
  { chunked = false, socketDeflate = false }: { chunked?: boolean; socketDeflate?: boolean } = {},
) =>
  RpcSerialization.RpcSerialization.of({
    ...json,
    makeUnsafe: () => {
      const parser = json.makeUnsafe();
      return {
        decode: parser.decode,
        encode: (response) => {
          const encoded = parser.encode(response);
          // The parser is synchronous. Only the chunk writer below can wait for zlib.
          if (
            chunked &&
            typeof encoded === "string" &&
            encoded.length >= DEFER_SNAPSHOT_CHARS &&
            isLargeSnapshotChunk(response)
          )
            return encoded;
          if (typeof encoded !== "string" || encoded.length < MIN_COMPRESSED_MESSAGE_LENGTH)
            return encoded;
          // The socket can reuse the previous update's text. Pre-compressing each one
          // separately loses that window. Larger messages still need iOS progress frames.
          if (socketDeflate && Buffer.byteLength(encoded) <= WS_MESSAGE_CHUNK_BYTES) return encoded;
          return NodeZlib.deflateRawSync(encoded);
        },
      };
    },
  });

export const deflatedJson = deflated(RpcSerialization.json);
export const deflatedSharedUpdatesJson = deflated(sharedUpdatesJson);

const chunkedUpdatesJson = deflated(sharedUpdatesJson, { chunked: true });
const socketUpdatesJson = deflated(sharedUpdatesJson, { chunked: true, socketDeflate: true });
const asksForDeflate = (url: URL) =>
  url.searchParams.get(WS_MESSAGE_COMPRESSION_QUERY_PARAM) === WS_MESSAGE_COMPRESSION_DEFLATE_RAW;

const asksForChunks = (url: URL) =>
  asksForDeflate(url) &&
  url.searchParams.get(WS_MESSAGE_FRAMING_QUERY_PARAM) === WS_MESSAGE_FRAMING_CHUNKS_V1;

/** The serialization a connection asked for: deflated JSON or plain JSON. */
export function rpcSerializationLayerFor(url: URL): Layer.Layer<RpcSerialization.RpcSerialization> {
  return asksForDeflate(url)
    ? Layer.succeed(RpcSerialization.RpcSerialization, deflatedJson)
    : RpcSerialization.layerJson;
}

/**
 * The same for the owner's own clients, who share the text of live updates. Not for a socket that
 * needs to inspect individual messages before they leave.
 */
export function ownerRpcSerializationLayerFor(
  url: URL,
  extensions?: string,
): Layer.Layer<RpcSerialization.RpcSerialization> {
  if (!asksForDeflate(url)) return layerSharedUpdatesJson;
  if (!asksForChunks(url))
    return Layer.succeed(RpcSerialization.RpcSerialization, deflatedSharedUpdatesJson);
  // The main WebSocket server enables permessage-deflate for clients that offer it.
  const deflates = extensions
    ?.split(",")
    .some((offer) => offer.split(";", 1)[0]?.trim() === "permessage-deflate");
  return Layer.succeed(
    RpcSerialization.RpcSerialization,
    deflates ? socketUpdatesJson : chunkedUpdatesJson,
  );
}

/** Independent messages expose progress to iOS, which hides WebSocket fragments until FIN. */
export function chunkSocketMessages(socket: Socket.Socket): Socket.Socket {
  return Socket.make({
    reader: socket.reader,
    writer: Effect.gen(function* () {
      const writer = yield* socket.writer;
      const lock = yield* Semaphore.make(1);
      const parts = (data: Uint8Array) =>
        Effect.gen(function* () {
          if (data.byteLength <= WS_MESSAGE_CHUNK_BYTES) return yield* writer.write(data);
          for (let offset = 0; offset < data.byteLength; offset += WS_MESSAGE_CHUNK_BYTES) {
            const part = data.subarray(offset, offset + WS_MESSAGE_CHUNK_BYTES);
            const bytes = new Uint8Array(WS_MESSAGE_CHUNK_HEADER_BYTES + part.byteLength);
            const header = new DataView(bytes.buffer);
            header.setUint32(0, WS_MESSAGE_CHUNK_MAGIC);
            header.setUint32(4, data.byteLength);
            header.setUint32(8, offset);
            bytes.set(part, WS_MESSAGE_CHUNK_HEADER_BYTES);
            yield* writer.write(bytes);
          }
        });
      const write: Socket.Writer["write"] = (data) => {
        // Keep the same place among large frames while compressing. A ping can still pass.
        if (typeof data === "string" && data.length >= DEFER_SNAPSHOT_CHARS) {
          return lock.withPermit(
            Effect.callback<Uint8Array>((resume) => {
              NodeZlib.deflateRaw(data, { chunkSize: pieceSize(data.length) }, (error, bytes) =>
                resume(error === null ? Effect.succeed(bytes) : Effect.die(error)),
              );
              // zlib cannot stop halfway, so its place is only free once it is done.
            }).pipe(Effect.uninterruptible, compressing.withPermit, Effect.flatMap(parts)),
          );
        }
        if (!(data instanceof Uint8Array) || data.byteLength <= WS_MESSAGE_CHUNK_BYTES)
          return writer.write(data);
        return lock.withPermit(parts(data));
      };
      return {
        write,
        writeAll: (chunks) => Effect.forEach(chunks, write, { discard: true }),
      } satisfies Socket.Writer;
    }),
  });
}

/** Only changes framing after authentication; locality is never an authorization signal. */
export function withChunkedMessages(
  request: HttpServerRequest.HttpServerRequest,
  url: URL,
): HttpServerRequest.HttpServerRequest {
  if (!asksForChunks(url)) return request;
  return Object.create(request, {
    upgrade: { get: () => request.upgrade.pipe(Effect.map(chunkSocketMessages)) },
  }) as HttpServerRequest.HttpServerRequest;
}
