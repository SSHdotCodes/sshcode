import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { expandHomeVariable } from "./pathExpansion.ts";

/**
 * Long commands run as jobs of their own that outlive a restart. `0` switches it off for the server
 * that owns the jobs, never for the commands themselves.
 */
export const restartJobsEnabled = (
  environment: NodeJS.ProcessEnv = process.env,
  platform = HostProcess.Platform.defaultValue(),
) => environment.T3CODE_RESTART_JOBS !== "0" && (platform === "linux" || platform === "darwin");

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  if (!environment || environment.length === 0) {
    return providerChildEnvironment(baseEnv);
  }

  const home = yield* HostProcess.HomeDirectory;
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  for (const variable of environment) {
    // Child processes do not apply shell expansion to environment values.
    next[variable.name] = expandHomeVariable(variable.name, variable.value, home);
  }
  return providerChildEnvironment(next);
});

/**
 * Claude Code clamps this ceiling to the active Anthropic model on each request,
 * including after a live switch. Unknown gateway models don't get that protection.
 * https://code.claude.com/docs/en/env-vars#claude-code-max-output-tokens
 */
export function withAnthropicClaudeOutputLimit(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const baseUrl = environment.ANTHROPIC_BASE_URL?.trim();
  const usesOtherProvider = [
    environment.CLAUDE_CODE_USE_BEDROCK,
    environment.CLAUDE_CODE_USE_VERTEX,
    environment.CLAUDE_CODE_USE_FOUNDRY,
    environment.CLAUDE_CODE_USE_ANTHROPIC_AWS,
    environment.CLAUDE_CODE_USE_MANTLE,
    environment.CLAUDE_CODE_USE_GATEWAY,
  ].some((value) => /^(1|true|yes|on)$/i.test(value?.trim() ?? ""));
  if (
    environment.CLAUDE_CODE_MAX_OUTPUT_TOKENS !== undefined ||
    usesOtherProvider ||
    (baseUrl && !/^https:\/\/api\.anthropic\.com\/?$/i.test(baseUrl))
  ) {
    return environment;
  }
  return { ...environment, CLAUDE_CODE_MAX_OUTPUT_TOKENS: "128000" };
}

// These configure the serving SSHCode process. The CLI shim supplies its own home,
// and chat temp, thread identity, provider homes and tool paths remain available.
const serverOnly = new Set([
  "T3CODE_ENVIRONMENT_LABEL",
  "T3CODE_RESTART_JOBS",
  "T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD",
  "T3CODE_HOME",
  "T3CODE_PORT",
  "T3CODE_MODE",
  "T3CODE_LOG_LEVEL",
  "T3CODE_LOG_WS_EVENTS",
  "T3CODE_CLOUD_HOST",
  "T3CODE_HOST",
  "T3CODE_NO_BROWSER",
  "T3CODE_BOOTSTRAP_FD",
  "T3CODE_DEV_ALLOWED_ORIGINS",
  "T3CODE_TAILSCALE_SERVE",
  "T3CODE_TAILSCALE_SERVE_PORT",
  // Meant for the background service's own server; another one that inherits it refuses to start.
  "T3_SERVICE_LAUNCHER_CONTEXT",
]);

/** Keep explicit tombstones so spawn APIs with extendEnv cannot restore server credentials. */
const providerChildEnvironment = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const next = { ...environment };
  for (const name of new Set([
    "T3CODE_DEV_AUTH_TOKEN",
    ...Object.keys(process.env),
    ...Object.keys(next),
  ])) {
    if (
      serverOnly.has(name) ||
      /^T3CODE_(?:RELAY_CONNECTOR|RELAY_CLIENT_OTLP|OTLP|TRACE)_/.test(name) ||
      /^T3CODE_.*(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY)$/i.test(name)
    ) {
      next[name] = undefined;
    }
  }
  return next;
};
