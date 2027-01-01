// @effect-diagnostics nodeBuiltinImport:off -- Resolves a command and its links in one step.
import * as NodeFS from "node:fs";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";

/**
 * Whether `command` leads to another program than when this was made, just before a start. SSHCode's
 * own update and Undo keep the version that runs, so it loses nothing, but the next start differs.
 * A command that cannot be read has not moved.
 */
export const makeProgramMoved = Effect.fnUntraced(function* (
  command: string,
  environment: NodeJS.ProcessEnv,
) {
  const platform = yield* HostProcess.Platform;
  const resolveExecutable = yield* SpawnExecutableResolution;
  const read = () => {
    try {
      const file = resolveExecutable(command, platform, environment);
      return file === undefined ? undefined : NodeFS.realpathSync(file);
    } catch {
      return undefined;
    }
  };
  const startedFrom = read();
  return Effect.sync(() => {
    const now = read();
    return startedFrom !== undefined && now !== undefined && now !== startedFrom;
  });
});
