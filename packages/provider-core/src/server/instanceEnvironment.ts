import type { ProviderInstanceEnvironment } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { expandHomePath } from "./pathExpansion.ts";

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
    next[variable.name] =
      variable.name === "CODEX_HOME" || variable.name === "CLAUDE_CONFIG_DIR"
        ? expandHomePath(variable.value, home)
        : variable.value;
  }
  return providerChildEnvironment(next);
});

// These configure the serving SSHCode process. The CLI shim supplies its own home,
// and chat temp, thread identity, provider homes and tool paths remain available.
const serverOnly = new Set([
  "T3CODE_ENVIRONMENT_LABEL",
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
