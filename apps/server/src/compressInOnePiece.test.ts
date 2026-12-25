// @effect-diagnostics nodeBuiltinImport:off - counts the pieces zlib itself hands back.
import * as NodeEvents from "node:events";
import * as NodeZlib from "node:zlib";

import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpServer, HttpServerResponse } from "effect/http";
import * as HttpPlatform from "effect/http/HttpPlatform";

import { compressionInOnePiece, pieceSize } from "./compressInOnePiece.ts";

const layerPlatform = NodeHttpPlatform.layer.pipe(Layer.provideMerge(HttpServer.layerServices));

/** The text of a list with `count` chats, which compresses about as well as a real one. */
const chatList = (count: number) => {
  let seed = 1;
  const word = () => (seed = (seed * 48_271) % 2_147_483_647).toString(36);
  return JSON.stringify(
    Array.from({ length: count }, () => ({
      id: `thread-${word()}${word()}${word()}`,
      title: `Fix ${word().slice(0, 3)} in ${word().slice(0, 3)}`,
      status: "completed",
      modelSelection: { instanceId: "claudeAgent", model: "opus", options: [] },
      runtimeMode: "full-access",
      pendingRuntimeRequest: null,
    })),
  );
};

const decompressed = {
  gzip: NodeZlib.gunzipSync,
  deflate: NodeZlib.inflateSync,
  br: NodeZlib.brotliDecompressSync,
  zstd: NodeZlib.zstdDecompressSync,
};

describe("compressInOnePiece", () => {
  it("leaves room for a whole chat list", async () => {
    const data = Buffer.from(chatList(8_000));
    expect(data.length).toBeGreaterThan(1_500_000);
    const pieces = async (options: NodeZlib.ZlibOptions) => {
      const gzip = NodeZlib.createGzip(options);
      let count = 0;
      gzip.on("data", () => count++);
      gzip.end(data);
      await NodeEvents.EventEmitter.once(gzip, "end");
      return count;
    };
    expect(await pieces({})).toBeGreaterThan(10);
    expect(await pieces({ chunkSize: pieceSize(data.length) })).toBeLessThanOrEqual(2);
  });

  it.effect.each(
    (["gzip", "deflate", "br", "zstd"] as const).flatMap((algorithm) =>
      [40, 8_000].map((chats) => ({ algorithm, chats })),
    ),
  )("answers as Effect's own compression does: $algorithm, $chats chats", ({ algorithm, chats }) =>
    Effect.gen(function* () {
      const platform = yield* HttpPlatform.HttpPlatform;
      const own = compressionInOnePiece(platform.compression);
      const text = chatList(chats);
      const answers = [
        HttpServerResponse.text(text, { contentType: "application/json" }),
        HttpServerResponse.text(text, { headers: { etag: '"one"', vary: "Origin" } }),
        HttpServerResponse.text(text, { headers: { etag: 'W/"two"', vary: "accept-encoding" } }),
        HttpServerResponse.text(text, { status: 404, headers: { vary: "*" } }),
      ];
      for (const answer of answers) {
        const [expected, actual] = yield* Effect.all([
          platform.compression.compressResponse(answer, algorithm, { level: 5 }),
          own.compressResponse(answer, algorithm, { level: 5 }),
        ]);
        const { "content-length": length, ...headers } = actual.headers;
        // Compressed at once, the same text may take a byte more or less.
        const { "content-length": _, ...expectedHeaders } = expected.headers;
        expect({ status: actual.status, headers }).toEqual({
          status: expected.status,
          headers: expectedHeaders,
        });
        if (actual.body._tag !== "Uint8Array") return expect.fail("not in memory");
        expect(length).toBe(String(actual.body.body.byteLength));
        expect(decompressed[algorithm](actual.body.body).toString()).toBe(text);
      }
    }).pipe(Effect.provide(layerPlatform)),
  );

  it.effect("leaves an answer that is a stream to the platform", () =>
    Effect.gen(function* () {
      const platform = yield* HttpPlatform.HttpPlatform;
      const answer = HttpServerResponse.stream(Stream.make(new TextEncoder().encode("text")));
      const compressed = yield* compressionInOnePiece(platform.compression).compressResponse(
        answer,
        "gzip",
      );
      expect(compressed.body._tag).not.toBe("Uint8Array");
      expect(compressed.headers["content-encoding"]).toBe("gzip");
    }).pipe(Effect.provide(layerPlatform)),
  );
});
