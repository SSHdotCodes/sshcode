import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { Command } from "effect/cli";
import { HttpServerError } from "effect/http";
import { vi } from "vite-plus/test";

import { serveCommand } from "./server.ts";

vi.mock("../server.ts", () => ({
  runServer: Effect.fail(
    new HttpServerError.ServeError({ cause: { code: "EADDRINUSE", port: 4918 } }),
  ),
}));

const start = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const base = yield* fs.makeTempDirectoryScoped();
  return yield* Command.runWith(serveCommand, { version: "0.0.0" })([
    "--base-dir",
    base,
    "--port",
    "4918",
  ]).pipe(Effect.flip);
});

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NetService.layer,
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
  ),
)("sshcode serve", (it) => {
  it.effect("names the busy port and how to choose another one", () =>
    Effect.gen(function* () {
      const error = yield* start;
      expect(error).toMatchObject({ _tag: "UserError" });
      expect(String(error)).toContain("4918");
      expect(String(error)).toContain("--port");
    }),
  );

  it.effect("explains a full disk even when the data directory could not be created", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const full = PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "makeDirectory",
        cause: { code: "ENOSPC" },
      });
      const error = yield* start.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          makeDirectory: () => Effect.fail(full),
        }),
      );
      expect(error).toMatchObject({ _tag: "UserError" });
      expect(String(error)).toContain("Free some space");
    }),
  );
});
