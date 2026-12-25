import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { MODELSCOPE_QWEN_INSTANCE_ID, ProviderInstanceId } from "@t3tools/contracts";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import type { ProviderUsageInstance } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import { qwenUsageReader } from "./qwenUsage.ts";
import { kimiUsageReader } from "./kimiUsage.ts";
import { vibeUsageReader } from "./vibeUsage.ts";

const readers = [vibeUsageReader, qwenUsageReader, kimiUsageReader].filter(
  (reader) => reader.kind === "transcripts",
);
const decodeConfig = Schema.decodeUnknownSync(AcpRegistrySettings);

function instance(
  agentId: string | undefined,
  suffix = "one",
): ProviderUsageInstance<AcpRegistrySettings> {
  return {
    instanceId: ProviderInstanceId.make(`registry-${suffix}`),
    configured: true,
    config: agentId === undefined ? undefined : decodeConfig({ agentId }),
    // Every process inherits these variables. Selecting by the presence of a home is wrong.
    environment: {
      QWEN_HOME: `~/qwen-${suffix}`,
      KIMI_SHARE_DIR: `~/kimi-${suffix}`,
      VIBE_HOME: `~/vibe-${suffix}`,
    },
  };
}

describe("registry usage composition", () => {
  it.effect("reads only the selected agent's home, with isolated Kimi instances", () =>
    Effect.gen(function* () {
      for (const [agentId, provider, expected] of [
        ["qwen-code", "qwen-code", "/sandbox/qwen-one/projects"],
        ["kimi", "kimi", "/sandbox/kimi-one/sessions"],
        ["mistral-vibe", "vibe", "/sandbox/vibe-one/logs/session/unified"],
      ] as const) {
        const sources = yield* Effect.forEach(readers, (reader) =>
          reader
            .directories(instance(agentId))
            .pipe(Effect.map((dirs) => ({ provider: reader.provider, dirs }))),
        );
        expect(sources.filter((source) => source.dirs.length > 0)).toEqual([
          {
            provider,
            dirs: [{ dir: expected, ...(provider === "kimi" ? { fileName: "wire.jsonl" } : {}) }],
          },
        ]);
      }
      const kimi = readers.find((reader) => reader.provider === "kimi")!;
      expect(yield* kimi.directories(instance("kimi", "two"))).toEqual([
        { dir: "/sandbox/kimi-two/sessions", fileName: "wire.jsonl" },
      ]);
      const kimiHomes = (environment: NodeJS.ProcessEnv) =>
        kimi
          .directories({ ...instance("kimi"), environment })
          .pipe(Effect.map((dirs) => dirs.map(({ dir }) => dir)));
      // Kimi CLI 1.x writes to ~/.kimi, Kimi Code 2.x to ~/.kimi-code; each has its own variable.
      expect(yield* kimiHomes({})).toEqual([
        "/sandbox/.kimi/sessions",
        "/sandbox/.kimi-code/sessions",
      ]);
      expect(yield* kimiHomes({ KIMI_CODE_HOME: "/work/kimi" })).toEqual(["/work/kimi/sessions"]);
      expect(
        yield* kimiHomes({ KIMI_SHARE_DIR: "/old/kimi", KIMI_CODE_HOME: "/work/kimi" }),
      ).toEqual(["/old/kimi/sessions", "/work/kimi/sessions"]);
      expect(
        yield* kimiHomes({ KIMI_SHARE_DIR: "/work/kimi", KIMI_CODE_HOME: "/work/kimi" }),
      ).toEqual(["/work/kimi/sessions"]);
      // ModelScope runs in its own home; the driver ignores QWEN_HOME for it.
      const qwen = readers.find((reader) => reader.provider === "qwen-code")!;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      expect(
        yield* qwen.directories({
          ...instance("qwen-code"),
          instanceId: ProviderInstanceId.make(MODELSCOPE_QWEN_INSTANCE_ID),
        }),
      ).toEqual([{ dir: path.join(stateDir, "qwen-modelscope", "projects") }]);
      for (const config of [undefined, "hermes", "other-agent", ""]) {
        for (const reader of readers)
          expect(yield* reader.directories(instance(config))).toEqual([]);
      }
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "registry-usage-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
      Effect.provideService(HostProcess.HomeDirectory, "/sandbox"),
    ),
  );
});
