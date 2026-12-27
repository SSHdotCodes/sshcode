// @effect-diagnostics nodeBuiltinImport:off - the client must read slowly, over a real connection.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpServer, HttpServerRequest } from "effect/http";

import { assetFileResponse } from "../http.ts";
import { keepIdleTunnelConnections } from "../httpResponseErrorGuard.ts";
import { openMediaFile, readMediaFileBytes } from "./MediaFile.ts";

it.effect("never returns the remaining prefix of a picture as the complete question image", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const source = path.join(dir, "chart.png");
    yield* fs.writeFileString(source, "header and image");
    const file = yield* openMediaFile(source);
    if (!file) return yield* Effect.die("not opened");
    yield* fs.truncate(source, 6);
    const error = yield* readMediaFileBytes(source, file).pipe(Effect.flip);
    expect(error._tag).toBe("MediaFileReadError");
  }).pipe(Effect.provide(NodeServices.layer)),
);

const layerTest = Layer.mergeAll(
  NodeHttpServer.layer(() => keepIdleTunnelConnections(NodeHttp.createServer()), {
    port: 0,
    host: "127.0.0.1",
  }),
  NodeServices.layer,
);

/** Reads one piece, runs `then`, and reads on. Gives how the answer ended. */
const readSlowly = (port: number, then: () => void) =>
  Effect.callback<{ readonly ended: "whole" | "broken"; readonly bytes: number }>((resume) => {
    let bytes = 0;
    const request = NodeHttp.get({ port, host: "127.0.0.1" }, (response) => {
      response.once("data", () => {
        response.pause();
        then();
        response.resume();
      });
      response.on("data", (piece: Buffer) => (bytes += piece.length));
      response.on("end", () => resume(Effect.succeed({ ended: "whole", bytes })));
      response.on("error", () => resume(Effect.succeed({ ended: "broken", bytes })));
    });
    return Effect.sync(() => void request.destroy());
  });

it.live("a video written anew while it is sent ends as broken instead of hanging", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
    const video = path.join(directory, "render.mp4");
    // More than the sockets between the two hold, so the rest is still in the file.
    const size = 40_000_000;
    yield* fileSystem.writeFile(video, new Uint8Array(size));
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const file = yield* openMediaFile(video);
        if (!file) return yield* Effect.die("not opened");
        const { source } = yield* HttpServerRequest.HttpServerRequest;
        return yield* assetFileResponse(
          { path: video, file, mimeType: "video/mp4" },
          undefined,
          undefined,
          "GET",
          undefined,
          Effect.sync(() => {
            if (source instanceof NodeHttp.IncomingMessage) source.socket.destroy();
          }),
        );
      }).pipe(Effect.orDie),
    );
    const server = yield* HttpServer.HttpServer;
    const port = "port" in server.address ? server.address.port : 0;

    expect(yield* readSlowly(port, () => {})).toEqual({ ended: "whole", bytes: size });
    const cut = yield* readSlowly(port, () => NodeFS.truncateSync(video, 100));
    expect(cut.ended).toBe("broken");
    expect(cut.bytes).toBeLessThan(size);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
