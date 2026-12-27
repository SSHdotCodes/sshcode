import { mcpServerVariableRecord } from "@t3tools/contracts";
import {
  type McpCommandHost,
  type McpProviderSessionConfig,
  withCommandsOnFirstUse,
} from "@t3tools/provider-core/server/mcpSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  findRepositoryRoot,
  skillOverrideSettingsPaths,
} from "../../provider/Drivers/ClaudeSkills.ts";
import type { ClaudeAgentSdkQueryOptions } from "./ClaudeAdapterV2.ts";

const decodeSettings = Schema.decodeUnknownOption(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeEnvironment = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.String));

/** Rules an administrator or the user wrote about MCP servers. Claude matches them against the command. */
const SERVER_RULES = [
  "allowedMcpServers",
  "deniedMcpServers",
  "allowManagedMcpServersOnly",
  "managedMcpServers",
  "policyHelper",
];
/** Launch arguments that change which servers or settings Claude reads. */
const OWN_SETUP_ARGUMENTS = [
  "strict-mcp-config",
  "mcp-config",
  "setting-sources",
  "settings",
  "plugin-dir",
  "worktree",
  "bare",
  "restricted",
  "safe-mode",
];
/** What Claude keeps from the commands it starts: its login, and hooks into its own runtime. */
const KEPT_FROM_COMMANDS =
  /^(?:OTEL_.*|NODE_OPTIONS|CLAUDE_TRUSTED_DEVICE_TOKEN|CLAUDE_CODE_(?:CHILD_SESSION|OAUTH_TOKEN|(?:OAUTH_TOKEN|API_KEY|WEBSOCKET_AUTH)_FILE_DESCRIPTOR))$/i;

/** What Claude gives a command server it starts, or undefined where its own rules must decide. */
const claudeCommandHost = Effect.fn("claudeCommandHost")(
  function* (cwd: string, env: NodeJS.ProcessEnv) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const config =
      env.CLAUDE_CONFIG_DIR ??
      path.join(env.HOME?.trim() || (yield* HostProcess.HomeDirectory), ".claude");
    const user = path.join(config, "settings.json");
    const files = skillOverrideSettingsPaths(
      path,
      config,
      cwd,
      platform,
      env,
      yield* findRepositoryRoot(cwd),
    );
    let userEnvironment: Readonly<Record<string, string>> = {};
    for (const file of [...files, path.join(config, "remote-settings.json")]) {
      if (yield* fs.exists(path.join(path.dirname(file), "managed-mcp.json"))) return undefined;
      if (!(yield* fs.exists(file))) continue;
      const settings = decodeSettings(yield* fs.readFileString(file));
      if (Option.isNone(settings)) return undefined;
      if (SERVER_RULES.some((rule) => settings.value[rule] !== undefined)) return undefined;
      if (settings.value.env === undefined) continue;
      const variables = decodeEnvironment(settings.value.env);
      // Claude applies a project's variables only where the user trusts the project.
      if (file !== user || Option.isNone(variables)) return undefined;
      userEnvironment = variables.value;
    }
    const host: McpCommandHost = {
      cwd,
      environment: Object.fromEntries(
        Object.entries({
          ...env,
          ...userEnvironment,
          CLAUDE_PROJECT_DIR: cwd,
          CLAUDECODE: "1",
        }).filter(([name]) => !KEPT_FROM_COMMANDS.test(name)),
      ),
    };
    return host;
  },
  Effect.orElseSucceed(() => undefined),
);

/** `options` with the user's command servers behind T3 addresses, each started by its first call. */
export const withClaudeCommandsOnFirstUse = Effect.fn("withClaudeCommandsOnFirstUse")(function* (
  options: ClaudeAgentSdkQueryOptions,
  session: McpProviderSessionConfig | undefined,
) {
  const { cwd, env, mcpServers, extraArgs = {} } = options;
  if (
    session?.relayCommands === undefined ||
    mcpServers === undefined ||
    cwd === undefined ||
    env === undefined ||
    !session.tools?.servers.some(
      ({ name, transport }) => transport.type === "stdio" && mcpServers[name]?.type === "stdio",
    ) ||
    OWN_SETUP_ARGUMENTS.some((name) => Object.hasOwn(extraArgs, name))
  )
    return options;
  const host = yield* claudeCommandHost(cwd, env);
  if (host === undefined) return options;
  const relayed = yield* withCommandsOnFirstUse(session, host);
  // Claude ends an http call after a minute, a command's only after this.
  const limit = Number(host.environment.MCP_TOOL_TIMEOUT);
  const timeout = Number.isSafeInteger(limit) && limit > 0 ? limit : 100_000_000;
  return {
    ...options,
    mcpServers: {
      ...mcpServers,
      ...Object.fromEntries(
        session.tools.servers.flatMap(({ name, transport }, index) => {
          const given = relayed?.tools?.servers[index]?.transport;
          return transport.type === "stdio" &&
            mcpServers[name]?.type === "stdio" &&
            given?.type === "http"
            ? [
                [
                  name,
                  {
                    type: "http" as const,
                    url: given.url,
                    headers: mcpServerVariableRecord(given.headers),
                    timeout,
                  },
                ],
              ]
            : [];
        }),
      ),
    },
  };
});
