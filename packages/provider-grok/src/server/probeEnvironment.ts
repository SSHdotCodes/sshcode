import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import type { GrokSettings } from "../settings.ts";

/**
 * Grok checks for a newer CLI when it launches. T3's health probes
 * (`grok --version`, `grok models`, `grok inspect --json`, ACP `initialize`)
 * run periodically in the background, so an update they start is invisible,
 * and on Windows it opens a console window for npm. Grok documents
 * `GROK_DISABLE_AUTOUPDATER=1` as process-scoped suppression, so probes set it
 * on a copy of the caller's environment. Sessions, text generation, and
 * `grok update` keep the caller's environment and update as the user configured.
 */
export function grokProbeEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...environment, GROK_DISABLE_AUTOUPDATER: "1" };
}

export const runGrokCliCommand = (
  grokSettings: Pick<GrokSettings, "binaryPath">,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) =>
  Effect.gen(function* () {
    const command = grokSettings.binaryPath || "grok";
    const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });
    return yield* spawnAndCollect(
      command,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: environment,
        shell: spawnCommand.shell,
      }),
    );
  });
