import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect } from "vite-plus/test";

import { FetchHttpClient } from "effect/http";
import { readGrokAccount } from "./usageLimits.ts";
import { makeGrokXSearch } from "./xSearch.ts";

// Uses the signed-in Grok on this machine and its real X search:
//   T3_GROK_X_SEARCH_LIVE=1 pnpm exec vp test run src/server/xSearch.live.test.ts
describe.runIf(process.env.T3_GROK_X_SEARCH_LIVE === "1")("grok X search (live)", () => {
  it.live(
    "finds a post from an empty folder",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-grok-x-search-" });
        const binaryPath = process.env.T3_GROK_X_SEARCH_BINARY ?? "grok";
        const { usageLimits } = yield* readGrokAccount({ binaryPath }, process.env);
        const search = yield* makeGrokXSearch({
          grokSettings: {
            enabled: true,
            binaryPath,
            homePath: "",
            shareMainFolder: false,
            customModels: [],
          },
          environment: process.env,
          usageLimits: Effect.succeed(usageLimits),
          cwd: yield* fileSystem.realPath(cwd),
          homeDirectory: yield* HostProcess.HomeDirectory,
        });
        const answer = yield* search(
          process.env.T3_GROK_X_SEARCH_QUERY ?? "from:xai newest 1 post",
        );
        yield* Effect.logInfo(`X search result length ${answer.length}`);
        expect(/https:\/\/x\.com\/\w+\/status\/\d+/u.test(answer)).toBe(true);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
      ),
    300_000,
  );
});
