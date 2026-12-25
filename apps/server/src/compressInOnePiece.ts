/**
 * HTTP answers are compressed with as few waits for the main thread as possible.
 *
 * zlib hands compressed bytes back in pieces of 16 KB, and starts on the next piece once the main
 * thread took the last one. On a server with many busy agents that takes 10 to 40 ms a piece, and
 * the chat list has 5 to 25 of them. So a big answer gets room for all of it at once, and a small
 * one is compressed right here, which costs less than a millisecond.
 *
 * @module compressInOnePiece
 */
import * as NodeZlib from "node:zlib";

import * as Effect from "effect/Effect";
import { HttpBody, HttpMiddleware, HttpServerResponse } from "effect/http";
import * as HttpPlatform from "effect/http/HttpPlatform";

const AT_ONCE_BYTES = 64 * 1024;
const SMALLEST_PIECE = 16 * 1024;
const LARGEST_PIECE = 4 * 1024 * 1024;

/** zlib's `chunkSize` for `bytes` of text, which shrinks to a third or less. */
export const pieceSize = (bytes: number) =>
  Math.min(LARGEST_PIECE, Math.max(SMALLEST_PIECE, Math.ceil(bytes / 2)));

type Finish = (error: Error | null, compressed: Uint8Array) => void;

interface Compressor {
  readonly atOnce: (data: Uint8Array) => Uint8Array;
  readonly inThread: (data: Uint8Array, finish: Finish) => void;
}

const compressor = (
  algorithm: HttpPlatform.CompressionAlgorithm,
  level: number | undefined,
  bytes: number,
): Compressor => {
  const { constants } = NodeZlib;
  const chunkSize = pieceSize(bytes);
  switch (algorithm) {
    case "gzip": {
      const options = { chunkSize, ...(level === undefined ? {} : { level }) };
      return {
        atOnce: (data) => NodeZlib.gzipSync(data, options),
        inThread: (data, finish) => NodeZlib.gzip(data, options, finish),
      };
    }
    case "deflate": {
      const options = { chunkSize, ...(level === undefined ? {} : { level }) };
      return {
        atOnce: (data) => NodeZlib.deflateSync(data, options),
        inThread: (data, finish) => NodeZlib.deflate(data, options, finish),
      };
    }
    case "br": {
      const params = {
        [constants.BROTLI_PARAM_SIZE_HINT]: bytes,
        ...(level === undefined ? {} : { [constants.BROTLI_PARAM_QUALITY]: level }),
      };
      return {
        atOnce: (data) => NodeZlib.brotliCompressSync(data, { params, chunkSize }),
        inThread: (data, finish) => NodeZlib.brotliCompress(data, { params, chunkSize }, finish),
      };
    }
    case "zstd": {
      const params = level === undefined ? {} : { [constants.ZSTD_c_compressionLevel]: level };
      return {
        atOnce: (data) => NodeZlib.zstdCompressSync(data, { params, chunkSize }),
        inThread: (data, finish) => NodeZlib.zstdCompress(data, { params, chunkSize }, finish),
      };
    }
  }
};

const compress = (
  data: Uint8Array,
  algorithm: HttpPlatform.CompressionAlgorithm,
  level: number | undefined,
) => {
  const { atOnce, inThread } = compressor(algorithm, level, data.byteLength);
  if (data.byteLength <= AT_ONCE_BYTES) return Effect.sync(() => atOnce(data));
  return Effect.callback<Uint8Array>((resume) => {
    inThread(data, (error, compressed) =>
      resume(error === null ? Effect.succeed(compressed) : Effect.die(error)),
    );
  });
};

/** The platform's compression, except for answers that are in memory already. */
export const compressionInOnePiece = (
  platform: HttpPlatform.Compression,
): HttpPlatform.Compression => ({
  algorithms: platform.algorithms,
  compressResponse: (response, algorithm, options) => {
    const { body } = response;
    if (body._tag !== "Uint8Array") {
      return platform.compressResponse(response, algorithm, options);
    }
    return Effect.map(compress(body.body, algorithm, options?.level), (compressed) => {
      const { etag, vary } = response.headers;
      const varies = vary?.split(",").map((name) => name.trim().toLowerCase()) ?? [];
      return HttpServerResponse.setHeaders(
        HttpServerResponse.setBody(
          response,
          HttpBody.uint8Array(compressed, response.headers["content-type"] ?? body.contentType),
        ),
        {
          "content-length": String(compressed.byteLength),
          "content-encoding": algorithm,
          vary:
            vary === undefined
              ? "Accept-Encoding"
              : varies.includes("*") || varies.includes("accept-encoding")
                ? vary
                : `${vary}, Accept-Encoding`,
          // The same answer in other bytes is no longer strongly the same.
          ...(etag !== undefined && !etag.startsWith("W/") ? { etag: `W/${etag}` } : {}),
        },
      );
    });
  },
});

/** `HttpMiddleware.compression`, with answers in memory compressed in one piece. */
export const compression = (options: Parameters<typeof HttpMiddleware.compression>[0]) => {
  const compressing = HttpMiddleware.compression(options);
  return <E, R>(httpApp: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.flatMap(HttpPlatform.HttpPlatform, (platform) =>
      Effect.provideService(compressing(httpApp), HttpPlatform.HttpPlatform, {
        ...platform,
        compression: compressionInOnePiece(platform.compression),
      }),
    );
};
