import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { MuseDriver } from "./driver.ts";
import type { MuseSdkHost } from "./sdk.ts";

vi.mock("./sdk.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sdk.ts")>()),
  createMuseSdkHost: async (): Promise<MuseSdkHost> => ({
    initializeResult: { grantedCapabilities: [] },
    connection: {
      request: (async () => ({
        providerId: "meta",
        models: [
          { modelId: "muse-test", displayLabel: "Muse", providerId: "meta", isDefault: true },
        ],
      })) as unknown as MuseSdkHost["connection"]["request"],
      command: (async () => ({})) as unknown as MuseSdkHost["connection"]["command"],
      mintCommandId: () => "test-command",
      onNotification: () => {},
      onServerRequest: () => {},
      onProtocolError: () => {},
      closed: new Promise(() => {}),
    },
    exited: new Promise(() => {}),
    close: async () => {},
  }),
}));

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
      HttpClient.make(() => Effect.die("Muse account tests must not make HTTP requests")),
    ),
  ),
);

/** The first account used 90% of its week. The second one has not been used at all. */
const setup = Effect.fnUntraced(function* (id: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "muse-account-test-" });
  const authPath = path.join(root, "auth.json");
  yield* TestClock.setTime(Date.parse("2026-12-01T12:00:00.000Z"));
  const binaryPath = writeFakeCli({
    directory: root,
    name: "muse",
    source: `
      import { existsSync, readFileSync } from "node:fs";
      const command = process.argv[2];
      if (command === "--version") {
        console.log("muse 1.5.1-R11278.1");
        process.exit(0);
      }
      if (!existsSync(process.env.MUSE_AUTH_PATH)) {
        process.stderr.write("not logged in: run muse login first\\n");
        process.exit(1);
      }
      console.log(
        JSON.stringify(
          readFileSync(process.env.MUSE_AUTH_PATH, "utf8") === "first"
            ? {
                allowance: {
                  tier: "First plan",
                  window: { usedPercent: 40, resetsAtMs: ${Date.parse("2026-12-01T14:00:00.000Z")} },
                  weekly: { usedPercent: 90, resetsAtMs: ${Date.parse("2026-12-05T00:00:00.000Z")} },
                },
              }
            : { allowance: null, reason: "server_sent_no_usage" },
        ),
      );
    `,
  });
  const create = MuseDriver.create({
    instanceId: ProviderInstanceId.make(id),
    displayName: "Muse",
    enabled: true,
    environment: [
      { name: "MUSE_AUTH_PATH", value: authPath, sensitive: false },
      { name: "META_API_KEY", value: "", sensitive: false },
    ],
    config: { ...MuseDriver.defaultConfig(), binaryPath },
  });
  return { fs, authPath, create };
});
const used = (snapshot: Pick<ServerProvider, "usageLimits">) =>
  snapshot.usageLimits?.windows.map(({ id, usedPercent }) => [id, usedPercent]);

it.layer(driverLayer)("Muse account change", (it) => {
  it.effect("a new sign-in after a sign-out does not get the last account's week", () =>
    Effect.gen(function* () {
      const { fs, authPath, create } = yield* setup("muse-signed-out");
      yield* fs.writeFileString(authPath, "first");
      const muse = yield* create;
      expect(used(yield* muse.snapshot.refresh)).toEqual([
        ["session", 40],
        ["weekly", 90],
      ]);
      yield* fs.remove(authPath);
      expect((yield* muse.snapshot.refresh).auth.status).toBe("unauthenticated");

      yield* fs.writeFileString(authPath, "second");
      // Also not after a restart of the server.
      for (const instance of [muse, yield* create]) {
        const next = yield* instance.snapshot.refresh;
        expect(used(next)).toEqual([["session", 0]]);
        expect(next.auth.label).toBeUndefined();
      }
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  );

  it.effect("nor when one account takes the other's place at once", () =>
    Effect.gen(function* () {
      const { fs, authPath, create } = yield* setup("muse-switched");
      yield* fs.writeFileString(authPath, "first");
      const muse = yield* create;
      const first = yield* muse.snapshot.refresh;
      expect(used(first)).toContainEqual(["weekly", 90]);

      yield* fs.writeFileString(authPath, "second");
      const later = DateTime.formatIso(yield* DateTime.now);
      const next = yield* muse.snapshot.streamChanges.pipe(
        Stream.filter(({ usageLimits }) => (usageLimits?.checkedAt ?? later) > later),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("30 seconds");
      expect(used(Option.getOrThrow(yield* Fiber.join(next)))).toEqual([["session", 0]]);
    }).pipe(Effect.provide(TestClock.layer()), Effect.scoped),
  );
});
