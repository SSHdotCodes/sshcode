import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { assert, describe, it } from "@effect/vitest";

import * as ServerConfig from "./config.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "creates private state, logs, worktrees, cache and attachment directories",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "sshcode-modes-" });
      const paths = yield* ServerConfig.deriveServerPaths(root, undefined);
      yield* ServerConfig.ensureServerDirectories(paths);
      for (const dir of [
        paths.stateDir,
        paths.logsDir,
        paths.worktreesDir,
        paths.attachmentsDir,
        paths.providerStatusCacheDir,
        paths.terminalLogsDir,
        paths.providerLogsDir,
      ]) {
        assert.equal((yield* fs.stat(dir)).mode & 0o777, 0o700);
      }
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

describe("otlpResource", () => {
  const resource = (resourceAttributes: Record<string, string>) =>
    ServerConfig.otlpResource(
      { mode: "web", otelEnvironment: { ...OtelEnvironment.none, resourceAttributes } },
      "box-1",
    );

  it("names the host, unless OTEL_RESOURCE_ATTRIBUTES already does", () => {
    assert.equal(resource({}).attributes["host.name"], "box-1");
    assert.equal(resource({ "host.name": "from-env" }).attributes["host.name"], "from-env");
    assert.equal(resource({ "host.name": "" }).attributes["host.name"], "box-1");
  });
});
