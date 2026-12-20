import { ProviderDriverKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";

export const PI_FLAVOR = {
  kind: ProviderDriverKind.make("pi"),
  label: "Pi",
  command: "pi",
} as const;

export const STEP_CODE_FLAVOR = {
  kind: ProviderDriverKind.make("stepCode"),
  label: "Step Code",
  command: "step",
  defaultProvider: "step",
  agentDirectoryEnv: "STEP_CODING_AGENT_DIR",
  sessionDirectoryEnv: "STEP_CODING_AGENT_SESSION_DIR",
} as const;

export type PiFlavor = typeof PI_FLAVOR | typeof STEP_CODE_FLAVOR;

export const findStepCodeBinary = Effect.fn("findStepCodeBinary")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const home = environment.HOME || environment.USERPROFILE;
  if (home) {
    const installed = yield* resolveCommandPath(
      path.join(home, ".stepcode", "bin", platform === "win32" ? "step.exe" : "step"),
      { env: environment },
    );
    if (installed) return installed;
  }
  return yield* resolveCommandPath(STEP_CODE_FLAVOR.command, { env: environment });
});

/**
 * Where Step Code keeps its sign-in: `STEPCODE_AUTH_PATH`, else beside the agent folder
 * (`STEP_CODING_AGENT_DIR`'s parent), else `~/.stepcode`.
 */
export function stepCodeAuthPath(
  environment: Readonly<Record<string, string | undefined>>,
  home: string,
  path: Path.Path,
): string {
  const explicit = environment.STEPCODE_AUTH_PATH?.trim();
  if (explicit) return explicit;
  const agent = environment[STEP_CODE_FLAVOR.agentDirectoryEnv]?.trim();
  return path.join(
    agent ? path.dirname(path.resolve(agent)) : path.join(home, ".stepcode"),
    "auth.json",
  );
}

/** The standalone Step Code build honors these without rewriting config.toml. */
export function stepCodeQuietEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...environment,
    STEPCODE_DISABLE_TELEMETRY: "1",
    STEPCODE_DISABLE_UPDATE_CHECK: "1",
  };
}
