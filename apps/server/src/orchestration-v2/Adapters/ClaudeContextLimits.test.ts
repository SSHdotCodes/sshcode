import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  claudeContextLimits,
  claimBackgroundCompaction,
  permitsClaudePreparation,
} from "./ClaudeContextLimits.ts";

type Usage = Awaited<ReturnType<Query["getContextUsage"]>>;
it.effect("reads only local summary limits and leaves counts and other contents out", () =>
  Effect.gen(function* () {
    let requested;
    const limits = yield* claudeContextLimits({
      getContextUsage: async (options) => {
        requested = options;
        return {
          maxTokens: 512_000,
          totalTokens: 4321,
          autoCompactThreshold: 479_000,
          isAutoCompactEnabled: true,
          model: "example",
        } as Usage;
      },
    });
    assert.deepEqual(requested, { detail: "summary" });
    assert.deepEqual(limits, {
      maxTokens: 512_000,
      autoCompactThreshold: 479_000,
      compactsAutomatically: true,
    });
  }),
);

it.effect("ignores missing or implausible readings and does not publish an inactive trigger", () =>
  Effect.gen(function* () {
    const limits = (values: Partial<Usage>) =>
      claudeContextLimits({ getContextUsage: async () => values as Usage });
    assert.isUndefined(yield* limits({ maxTokens: 0, isAutoCompactEnabled: true }));
    assert.isUndefined(yield* limits({ maxTokens: 512_000 }));
    assert.isUndefined(
      yield* claudeContextLimits({
        getContextUsage: async () => {
          throw new Error("closed");
        },
      }),
    );
    for (const isAutoCompactEnabled of [true, false]) {
      assert.deepEqual(
        yield* limits({
          maxTokens: 512_000,
          autoCompactThreshold: isAutoCompactEnabled ? 550_000 : 479_000,
          isAutoCompactEnabled,
        }),
        { maxTokens: 512_000, compactsAutomatically: isAutoCompactEnabled },
      );
    }
  }),
);

it.effect("claims a query once only after verifying that Claude's own precomputation is off", () =>
  Effect.gen(function* () {
    for (const mode of ["default", "enabled", "disabled", "unavailable", "ignored"] as const) {
      let writes = 0;
      let enabled = mode === "disabled" ? false : mode === "enabled" ? true : undefined;
      const query = {
        getSettings: async () => ({ effective: { precomputeCompactionEnabled: enabled } }),
        applyFlagSettings: async () => {
          writes++;
          if (mode !== "ignored") enabled = false;
        },
      };
      const claim = yield* claimBackgroundCompaction(
        mode === "unavailable" ? { applyFlagSettings: query.applyFlagSettings } : query,
      );
      const valid = mode === "default" || mode === "enabled";
      assert.equal(yield* claim, valid);
      assert.equal(yield* claim, valid);
      assert.equal(writes, mode === "disabled" || mode === "unavailable" ? 0 : 1);
    }
  }),
);

it.effect("rechecks user, project, local and launch settings before preparing the fork", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const cwd = path.join(dir, "nested");
    yield* fs.makeDirectory(path.join(dir, ".git"));
    yield* fs.makeDirectory(path.join(dir, ".claude"));
    yield* fs.makeDirectory(path.join(cwd, ".claude"), { recursive: true });
    const permitted = (launchSettings?: string) =>
      permitsClaudePreparation({ configDir: dir, cwd, environment: {}, launchSettings });
    const disable = '{"precomputeCompactionEnabled":false}';
    const enable = '{"precomputeCompactionEnabled":true}';
    assert.isTrue(yield* permitted());
    yield* fs.writeFileString(path.join(dir, "settings.json"), disable);
    assert.isFalse(yield* permitted());
    yield* fs.writeFileString(path.join(cwd, ".claude", "settings.json"), enable);
    assert.isTrue(yield* permitted());
    yield* fs.writeFileString(
      path.join(cwd, ".claude", "settings.local.json"),
      '// owner setting\n{"precomputeCompactionEnabled":false,}',
    );
    assert.isFalse(yield* permitted());
    yield* fs.writeFileString(path.join(dir, ".claude", "settings.local.json"), enable);
    assert.isTrue(yield* permitted());
    assert.isFalse(yield* permitted(disable));
    assert.isFalse(yield* permitted("../settings.json"));
    assert.isTrue(yield* permitted(enable));
  }).pipe(Effect.provide(NodeServices.layer)),
);
