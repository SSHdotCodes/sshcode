import type { Query } from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import {
  findRepositoryRoot,
  skillOverrideSettingsPaths,
} from "../../provider/Drivers/ClaudeSkills.ts";

export interface ClaudeContextLimits {
  readonly maxTokens: number;
  readonly compactsAutomatically: boolean;
  readonly autoCompactThreshold?: number;
}

/** The local summary gives the current window and Claude's trigger after
 * reserving space. Full detail would also make token-count API requests.
 * Keep only the limits. The input count still comes from the actual response. */
export function claudeContextLimits(query: Pick<Query, "getContextUsage">) {
  return Effect.tryPromise(() => query.getContextUsage({ detail: "summary" })).pipe(
    Effect.timeout("2 seconds"),
    Effect.map((summary): ClaudeContextLimits | undefined => {
      if (!summary) return undefined;
      const { maxTokens, autoCompactThreshold: trigger, isAutoCompactEnabled } = summary;
      if (
        !Number.isSafeInteger(maxTokens) ||
        maxTokens <= 0 ||
        typeof isAutoCompactEnabled !== "boolean"
      )
        return undefined;
      return {
        maxTokens,
        compactsAutomatically: isAutoCompactEnabled,
        ...(isAutoCompactEnabled &&
        trigger !== undefined &&
        Number.isSafeInteger(trigger) &&
        trigger > 0 &&
        trigger <= maxTokens
          ? { autoCompactThreshold: trigger }
          : {}),
      };
    }),
    Effect.orElseSucceed(() => undefined),
  );
}

// The SDK doesn't currently declare getSettings. Only take over if this process can
// confirm that Claude won't prepare a competing summary for the same conversation.
export function claimBackgroundCompaction(query: Pick<Query, "applyFlagSettings">) {
  return Effect.cached(
    Effect.tryPromise(async () => {
      const { getSettings } = query as {
        getSettings?: () => Promise<{ effective: { precomputeCompactionEnabled?: boolean } }>;
      };
      if (!getSettings) return false;
      const { effective } = await getSettings.call(query);
      if (effective.precomputeCompactionEnabled === false) return false;
      await query.applyFlagSettings({ precomputeCompactionEnabled: false });
      return (await getSettings.call(query)).effective.precomputeCompactionEnabled === false;
    }).pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => false),
    ),
  );
}

const decodeCompactionPreference = Schema.decodeUnknownOption(
  fromLenientJson(
    Schema.Struct({ precomputeCompactionEnabled: Schema.optionalKey(Schema.Boolean) }),
  ),
);

// Check the original files again just before starting paid work. The live process
// now reports SSHCode's own flag. An owner edit must still take effect.
export const permitsClaudePreparation = Effect.fn("Claude.permitsPreparation")(function* (input: {
  readonly configDir?: string | undefined;
  readonly cwd: string | null;
  readonly launchSettings?: string | null | undefined;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = input.configDir ?? path.join(yield* HostProcess.HomeDirectory, ".claude");
  const root = input.cwd === null ? undefined : yield* findRepositoryRoot(input.cwd);
  const files = skillOverrideSettingsPaths(
    path,
    home,
    input.cwd ?? undefined,
    yield* HostProcess.Platform,
    input.environment,
    root,
  );
  const read = (target: string) =>
    fs.readFileString(target).pipe(
      Effect.map(
        (raw) =>
          Option.getOrUndefined(decodeCompactionPreference(raw))?.precomputeCompactionEnabled,
      ),
      Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? undefined : false)),
    );
  const preferences = yield* Effect.forEach(files, read, { concurrency: "unbounded" });
  const managed = preferences.findLast(
    (flag, i) => flag !== undefined && path.basename(files[i]!) === "managed-settings.json",
  );
  if (managed !== undefined) return managed;
  const launch = input.launchSettings?.trim();
  if (launch) {
    const option = launch.startsWith("{")
      ? Option.getOrUndefined(decodeCompactionPreference(launch))?.precomputeCompactionEnabled
      : yield* read(path.resolve(input.cwd ?? ".", launch));
    if (option !== undefined) return option;
  }
  return preferences.findLast((flag) => flag !== undefined) ?? true;
});
