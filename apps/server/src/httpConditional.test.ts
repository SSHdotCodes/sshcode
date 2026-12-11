import { assert, describe, it } from "@effect/vitest";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";

import { layerHttpCompression } from "./http.ts";
import { matchesConditionalHeaders, matchesIfNoneMatch, weakFileEtag } from "./httpConditional.ts";

describe("httpConditional", () => {
  it("matches weak and strong ETags and wildcard If-None-Match", () => {
    const etag = weakFileEtag(1024n, 1_700_000_000_000);
    assert.isTrue(matchesIfNoneMatch(etag, etag));
    assert.isTrue(matchesIfNoneMatch(etag.slice(2), etag));
    assert.isTrue(matchesIfNoneMatch(`"other", ${etag}`, etag));
    assert.isTrue(matchesIfNoneMatch("*", etag));
    assert.isFalse(matchesIfNoneMatch('"other"', etag));
    assert.isFalse(matchesIfNoneMatch(undefined, etag));
  });

  it("gives If-None-Match precedence over If-Modified-Since per RFC 9110", () => {
    const lastModified = "Mon, 01 Jan 2024 00:00:00 GMT";
    assert.isFalse(
      matchesConditionalHeaders({
        ifNoneMatch: '"stale"',
        ifModifiedSince: "Tue, 02 Jan 2024 00:00:00 GMT",
        etag: 'W/"fresh"',
        lastModified,
      }),
    );
    assert.isTrue(
      matchesConditionalHeaders({
        ifModifiedSince: "Tue, 02 Jan 2024 00:00:00 GMT",
        lastModified,
      }),
    );
  });
});

describe("layerHttpCompression", () => {
  const payload = JSON.stringify({
    rows: Array.from({ length: 40 }, (_, i) => ({ id: i, text: "hello world repeated content" })),
  });
  const appLayer = Layer.mergeAll(
    layerHttpCompression,
    HttpRouter.add(
      "GET",
      "/test-payload",
      Effect.succeed(HttpServerResponse.text(payload, { contentType: "application/json" })),
    ),
  ).pipe(Layer.provideMerge(NodeHttpPlatform.layer), Layer.provideMerge(HttpServer.layerServices));

  it.effect("negotiates zstd when accepted and compresses payloads smaller than raw", () =>
    Effect.gen(function* () {
      const { handler, dispose } = HttpRouter.toWebHandler(appLayer);
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const zstdResponse = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/test-payload", {
            headers: { "accept-encoding": "zstd, br, gzip" },
          }),
        ),
      );
      assert.strictEqual(zstdResponse.status, 200);
      assert.strictEqual(zstdResponse.headers.get("content-encoding"), "zstd");
      const zstdBytes = yield* Effect.promise(() => zstdResponse.arrayBuffer());
      assert.isBelow(zstdBytes.byteLength, Buffer.byteLength(payload));

      // Old clients that only advertise gzip still receive gzip.
      const gzipResponse = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/test-payload", {
            headers: { "accept-encoding": "gzip" },
          }),
        ),
      );
      assert.strictEqual(gzipResponse.status, 200);
      assert.strictEqual(gzipResponse.headers.get("content-encoding"), "gzip");
    }),
  );
});
