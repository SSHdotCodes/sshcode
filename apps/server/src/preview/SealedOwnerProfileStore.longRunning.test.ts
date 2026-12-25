// @effect-diagnostics nodeBuiltinImport:off - puts V8 in the state of a long-running server.
import * as NodeV8 from "node:v8";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { expect } from "vite-plus/test";

// What V8 does by itself after compiling about 1 MB of patterns, see base64BodyEnd.
NodeV8.setFlagsFromString("--no-regexp-optimization");
const { createSealedOwnerProfileStore } = await import("./SealedOwnerProfileStore.ts");

it.effect("opens a profile with much site data after days of uptime", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const profilesDir = yield* fs.makeTempDirectoryScoped({ prefix: "sealed-long-running-" });
    const keys = new Map<string, string>();
    const store = createSealedOwnerProfileStore({
      profilesDir,
      keyring: {
        get: async (account) => keys.get(account),
        set: async (account, value) => void keys.set(account, value),
      },
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => store.dispose()));
    const origins = [
      {
        origin: "https://example.com",
        localStorage: [{ name: "drafts", value: "x".repeat(6_000_000) }],
      },
    ];
    yield* Effect.promise(() => store.save("default", { cookies: [], origins }, 1));
    const loaded = yield* Effect.promise(() => store.load("default"));
    expect(loaded.state.origins).toEqual(origins);
  }).pipe(Effect.provide(NodeServices.layer)),
);
