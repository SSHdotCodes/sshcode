import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as TestClock from "effect/testing/TestClock";

import { MuseDriver } from "./driver.ts";

const driverLayer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Muse sign-in watch tests must not make HTTP requests")),
    ),
  ),
);

it.layer(driverLayer)("Muse driver sign-in file watch", (it) => {
  it.effect("refreshes the card after its auth file appears", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "muse-watch-test-" });
      const authPath = path.join(root, "config", "muse", "auth.json");
      const invocationLogPath = path.join(root, "invocations.log");
      const binaryPath = writeFakeCli({
        directory: root,
        name: "muse",
        source: `
          import { appendFileSync, existsSync } from "node:fs";
          const command = process.argv[2];
          appendFileSync(${JSON.stringify(invocationLogPath)}, command + "\\n");
          if (command === "--version") {
            console.log("muse 1.0.3-R2198.1");
            process.exit(0);
          }
          if (command === "usage") {
            if (existsSync(process.env.MUSE_AUTH_PATH)) {
              console.log(JSON.stringify({ allowance: null }));
              process.exit(0);
            }
            process.stderr.write("not logged in: run muse login first\\n");
            process.exit(1);
          }
          process.exit(2);
        `,
      });
      const instance = yield* MuseDriver.create({
        instanceId: ProviderInstanceId.make("muse-watch-test"),
        displayName: "Muse watch test",
        enabled: true,
        environment: [
          { name: "MUSE_AUTH_PATH", value: authPath, sensitive: false },
          { name: "META_API_KEY", value: "", sensitive: false },
        ],
        config: { ...MuseDriver.defaultConfig(), binaryPath },
      });

      const signedOut = yield* instance.snapshot.refresh;
      expect(signedOut.auth.status).toBe("unauthenticated");
      const invocationsBefore = (yield* fs.readFileString(invocationLogPath)).trim().split("\n");

      yield* fs.makeDirectory(path.dirname(authPath), { recursive: true });
      yield* fs.writeFileString(authPath, "fixture marker\n");
      const refreshed = yield* Deferred.make<void>();
      yield* instance.snapshot.streamChanges.pipe(
        Stream.runForEach(() =>
          fs
            .readFileString(invocationLogPath)
            .pipe(
              Effect.flatMap((contents) =>
                contents.trim().split("\n").length > invocationsBefore.length
                  ? Deferred.succeed(refreshed, undefined)
                  : Effect.void,
              ),
            ),
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("30 seconds");
      yield* Deferred.await(refreshed);

      const invocationsAfter = (yield* fs.readFileString(invocationLogPath)).trim().split("\n");
      expect(invocationsAfter.length).toBeGreaterThan(invocationsBefore.length);
      expect(invocationsAfter.slice(invocationsBefore.length)).toContain("--version");
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  );
});
