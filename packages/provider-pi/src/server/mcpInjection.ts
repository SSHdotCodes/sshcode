import * as Schema from "effect/Schema";
import { mcpServerVariableRecord } from "@t3tools/contracts";
import { PI_FLAVOR, STEP_CODE_FLAVOR, stepCodeQuietEnvironment, type PiFlavor } from "./flavor.ts";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import {
  PI_T3_MCP_EXTENSION_FILENAME,
  PI_T3_MCP_EXTENSION_SOURCE,
  T3_MCP_BEARER_ENV,
  T3_MCP_URL_ENV,
  T3_PI_USER_MCP_ENV,
  T3_PI_RUNTIME_MODE_ENV,
  T3_PI_MCP_EXTENSION_PATH_ENV,
  T3_SUBAGENTS_OFF_ENV,
  T3_PI_SUBAGENT_ENV,
  T3_PI_INSTRUCTIONS_ENV,
  T3_PI_TOKENS_LOW_ENV,
} from "./mcpExtensionSource.ts";

const RESERVED_PI_LAUNCH_ARGUMENTS = new Set([
  "--continue",
  "-c",
  "--export",
  "--fork",
  "--help",
  "-h",
  "--list-models",
  "--mode",
  "--no-session",
  "--print",
  "-p",
  "--resume",
  "-r",
  "--session",
  "--session-id",
  "--version",
  "-v",
]);

const RESERVED_STEP_LAUNCH_ARGUMENTS = new Set([
  "--approval-mode",
  "--cwd",
  "--include-live-events",
  "--non-interactive-approval",
  "--non-interactive-denial",
  "--plan",
  "--plan-review-surface",
  "--sdk-stdio",
  "--tool-override",
]);

const STEP_FILE_CHANGE_TOOLS = ["write_file", "edit_file", "apply_patch"] as const;
export const isStepFileChangeTool = (name: string) =>
  STEP_FILE_CHANGE_TOOLS.some((tool) => tool === name);

const PI_ARGUMENTS_WITH_VALUES = new Set([
  "--api-key",
  "--append-system-prompt",
  "--exclude-tools",
  "-xt",
  "--extension",
  "-e",
  "--model",
  "--models",
  "--name",
  "-n",
  "--prompt-template",
  "--provider",
  "--session-dir",
  "--skill",
  "--system-prompt",
  "--theme",
  "--thinking",
  "--tools",
  "-t",
  "--tui-mode",
  "--use-theme",
]);

const PI_ARGUMENTS_WITHOUT_VALUES = new Set([
  "--approve",
  "-a",
  "--no-approve",
  "-na",
  "--no-builtin-tools",
  "-nbt",
  "--no-context-files",
  "-nc",
  "--no-extensions",
  "-ne",
  "--no-mcp",
  "--no-prompt-templates",
  "-np",
  "--no-skills",
  "-ns",
  "--no-themes",
  "--no-tools",
  "-nt",
  "--offline",
  "--verbose",
]);

export type PiLaunchArgsResolution =
  | { readonly ok: true; readonly args: ReadonlyArray<string>; readonly sessionDir?: string }
  | { readonly ok: false; readonly message: string };

function reservedPiArgument(arg: string, flavor: PiFlavor): string | undefined {
  const reservedArgs =
    flavor === STEP_CODE_FLAVOR
      ? [...RESERVED_PI_LAUNCH_ARGUMENTS, ...RESERVED_STEP_LAUNCH_ARGUMENTS]
      : RESERVED_PI_LAUNCH_ARGUMENTS;
  for (const reserved of reservedArgs) {
    if (arg === reserved || (reserved.startsWith("--") && arg.startsWith(`${reserved}=`))) {
      return reserved;
    }
  }
  return undefined;
}

function normalizePiBuiltInEqualsArguments(args: ReadonlyArray<string>): ReadonlyArray<string> {
  return args.flatMap((arg) => {
    const equalsIndex = arg.indexOf("=");
    if (equalsIndex <= 0) return [arg];
    const option = arg.slice(0, equalsIndex);
    return PI_ARGUMENTS_WITH_VALUES.has(option) ? [option, arg.slice(equalsIndex + 1)] : [arg];
  });
}

/**
 * Pi launch arguments may configure resources, models, tools, trust, and
 * storage. T3 owns RPC mode and session identity, so arguments that select a
 * different execution mode or native session are rejected before spawn.
 */
export function resolvePiLaunchArgs(
  launchArgs: string,
  flavor: PiFlavor = PI_FLAVOR,
): PiLaunchArgsResolution {
  // Pi parses equals-form tokens only as extension flags, even when their name
  // matches a built-in option. Split known built-ins while leaving arbitrary
  // extension flags in their native form.
  const args = normalizePiBuiltInEqualsArguments(tokenizeCliArgs(launchArgs));
  let sessionDir: string | undefined;
  let hasProvider = false;
  let hasModel = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    const reserved = reservedPiArgument(arg, flavor);
    if (reserved !== undefined) {
      return {
        ok: false,
        message: `${flavor.label} launch argument '${reserved}' is controlled by SSHCode and cannot be overridden.`,
      };
    }
    if (arg === "--") {
      return {
        ok: false,
        message: `${flavor.label} launch arguments cannot include positional prompts.`,
      };
    }
    if (PI_ARGUMENTS_WITH_VALUES.has(arg)) {
      const value = args[index + 1];
      if (
        value === undefined ||
        (flavor === STEP_CODE_FLAVOR && reservedPiArgument(value, flavor))
      ) {
        return { ok: false, message: `${flavor.label} launch argument '${arg}' requires a value.` };
      }
      if (arg === "--session-dir") sessionDir = value;
      if (arg === "--provider") hasProvider = true;
      if (arg === "--model") hasModel = true;
      index += 1;
      continue;
    }
    if (PI_ARGUMENTS_WITHOUT_VALUES.has(arg) || (arg.startsWith("--") && arg.includes("="))) {
      continue;
    }
    if (arg.startsWith("--")) {
      // Pi extensions may register arbitrary long flags. Treat one following
      // non-flag token as that extension flag's value.
      if (
        args[index + 1] !== undefined &&
        !args[index + 1]!.startsWith("-") &&
        !args[index + 1]!.startsWith("@")
      ) {
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      return {
        ok: false,
        message: `${flavor.label} launch argument '${arg}' is not supported by SSHCode.`,
      };
    }
    return {
      ok: false,
      message: `${flavor.label} launch arguments cannot include positional prompt '${arg}'.`,
    };
  }
  // Pi 1.0 exits at startup on `--provider` without `--model`; older versions
  // silently ran another provider's default model. Rejecting it here makes
  // every spawn site report the reason instead of a bare exit code.
  if (hasProvider && !hasModel) {
    return {
      ok: false,
      message: `${flavor.label} launch argument '--provider' requires '--model'.`,
    };
  }
  return { ok: true, args, ...(sessionDir ? { sessionDir } : {}) };
}

function bearerTokenFromAuthorizationHeader(header: string): string {
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : header;
}

function normalizedPiPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

function hasExplicitExtension(args: ReadonlyArray<string>, extensionPath: string): boolean {
  const wanted = normalizedPiPath(extensionPath);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg !== "--extension" && arg !== "-e") continue;
    const configured = args[index + 1];
    if (configured !== undefined && normalizedPiPath(configured) === wanted) return true;
    index += 1;
  }
  return false;
}

function withoutExplicitExtensions(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const filtered: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--extension" || arg === "-e") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--extension=") || arg.startsWith("-e=")) continue;
    filtered.push(arg);
  }
  return filtered;
}

function withoutToolSelectionArgs(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const filtered: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--tools" || arg === "-t" || arg === "--exclude-tools" || arg === "-xt") {
      index += 1;
      continue;
    }
    if (
      arg === "--no-tools" ||
      arg === "-nt" ||
      arg === "--no-builtin-tools" ||
      arg === "-nbt" ||
      arg.startsWith("--tools=") ||
      arg.startsWith("-t=") ||
      arg.startsWith("--exclude-tools=") ||
      arg.startsWith("-xt=")
    ) {
      continue;
    }
    filtered.push(arg);
  }
  return filtered;
}

function piT3McpExtensionDestPath(cacheDir: string): string {
  return `${cacheDir.replace(/\\/g, "/")}/${PI_T3_MCP_EXTENSION_FILENAME}`;
}

export const materializePiT3McpExtension = Effect.fn("materializePiT3McpExtension")(function* (
  cacheDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(cacheDir, { recursive: true });
  const dest = piT3McpExtensionDestPath(cacheDir);
  const existing = yield* fs.readFileString(dest).pipe(Effect.orElseSucceed(() => ""));
  if (existing !== PI_T3_MCP_EXTENSION_SOURCE) {
    yield* fs.writeFileString(dest, PI_T3_MCP_EXTENSION_SOURCE);
  }
  return dest;
});

const encodeMcpFile = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const writePiMcpFile = Effect.fn(function* (session: McpProviderSessionConfig | undefined) {
  const userServers = (session?.tools?.servers ?? []).map(({ name, transport }) => [
    name,
    transport.type === "stdio"
      ? {
          command: transport.command,
          args: transport.args,
          env: mcpServerVariableRecord(transport.env),
        }
      : {
          url: transport.url,
          headers: mcpServerVariableRecord(transport.headers),
          ...(transport.oauth === undefined
            ? {}
            : {
                oauth: {
                  clientId: transport.oauth.clientId,
                  clientSecret: transport.oauth.clientSecret?.value,
                },
              }),
        },
  ]);
  if (!userServers.length) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "sshcode-pi-mcp-" });
  const path = `${directory}/servers.json`;
  yield* fs.writeFileString(path, encodeMcpFile(Object.fromEntries(userServers)), {
    flag: "wx",
    mode: 0o600,
  });
  return path;
});

export function buildPiRpcLaunch(input: {
  readonly userMcpFile?: string | undefined;
  readonly launchArgs: ReadonlyArray<string>;
  readonly flavor?: PiFlavor;
  readonly environment: NodeJS.ProcessEnv;
  readonly mcpSession: McpProviderSessionConfig | undefined;
  readonly extensionPath: string | undefined;
  readonly sessionPath?: string | undefined;
  readonly ephemeral?: boolean;
  readonly disableExtensions?: boolean;
  readonly disableTools?: boolean;
  readonly runtimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  /** Shortens the baked orchestration rules for this chat. */
  readonly subagentsOff?: boolean;
  /** The rules at the current Settings > Agents levels, replacing the baked ones. */
  readonly instructions?: string;
  /** Token use Low: no tool index beside `t3_tool`'s own. */
  readonly lowTokens?: boolean;
  readonly isSubagent?: boolean;
}): {
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly hasT3Mcp: boolean;
} {
  const hasT3Extension = input.disableExtensions !== true && input.extensionPath !== undefined;
  const hasT3Mcp = hasT3Extension && input.mcpSession !== undefined;
  const extensionSafeArgs =
    input.disableExtensions === true
      ? withoutExplicitExtensions(input.launchArgs)
      : input.launchArgs;
  const launchArgs =
    input.disableTools === true ? withoutToolSelectionArgs(extensionSafeArgs) : extensionSafeArgs;
  const stepCode = input.flavor === STEP_CODE_FLAVOR;
  const fullAccess = input.runtimeMode === "full-access";
  const auto = input.runtimeMode === "auto";
  const args = [
    "--mode",
    "rpc",
    ...(stepCode ? ["--no-update-check", "--include-live-events"] : []),
    ...(input.ephemeral === true
      ? ["--no-session"]
      : input.sessionPath !== undefined
        ? ["--session", input.sessionPath]
        : []),
    ...launchArgs,
    ...(stepCode
      ? [
          // The low-level auto flag takes precedence over Step's Full Access preset.
          ...(fullAccess ? [] : ["--approval-mode", auto ? "auto" : "confirm"]),
          "--non-interactive-approval",
          fullAccess || auto ? "allow" : "deny",
          "--non-interactive-denial",
          "continue",
          "--tool-override",
          "exit_plan_mode=allow",
          ...(input.runtimeMode === "auto-accept-edits"
            ? STEP_FILE_CHANGE_TOOLS.flatMap((name) => ["--tool-override", `${name}=allow`])
            : []),
          ...(hasT3Extension ? ["--plan-review-surface"] : []),
        ]
      : []),
    // Restrictions follow user launch args so a configured --tools or
    // --extension cannot silently re-enable unattended text-generation code.
    ...(input.disableExtensions === true ? ["--no-extensions"] : []),
    ...(input.disableTools === true ? ["--no-tools"] : []),
  ];
  if (
    hasT3Extension &&
    input.extensionPath !== undefined &&
    !hasExplicitExtension(args, input.extensionPath)
  ) {
    args.push("--extension", input.extensionPath);
  }
  const environment = stepCode
    ? stepCodeQuietEnvironment(input.environment)
    : { ...input.environment };
  // These values belong to the current T3 session. Never let a Pi child reuse
  // credentials inherited from the server or a parent provider process.
  delete environment[T3_MCP_URL_ENV];
  delete environment.SSHC_APP_SESSION_MCP;
  delete environment[T3_PI_USER_MCP_ENV];
  delete environment[T3_MCP_BEARER_ENV];
  delete environment[T3_PI_MCP_EXTENSION_PATH_ENV];
  delete environment[T3_SUBAGENTS_OFF_ENV];
  delete environment[T3_PI_SUBAGENT_ENV];
  delete environment[T3_PI_INSTRUCTIONS_ENV];
  delete environment[T3_PI_TOKENS_LOW_ENV];
  if (stepCode) {
    delete environment.STEP_APPROVAL_MODE;
    delete environment.STEP_PERMISSION_MODE;
    delete environment.STEP_NONINTERACTIVE_APPROVAL;
  }

  return {
    args,
    env: {
      ...environment,
      ...(stepCode
        ? {
            STEP_PERMISSION_PRESET: fullAccess ? "full-access" : auto ? "approve-for-me" : "ask",
            ...(fullAccess ? {} : { STEP_APPROVAL_MODE: auto ? "auto" : "confirm" }),
            STEP_NON_INTERACTIVE_APPROVAL: fullAccess || auto ? "allow" : "deny",
            STEP_NON_INTERACTIVE_DENIAL: "continue",
          }
        : {}),
      ...(hasT3Extension && input.extensionPath !== undefined
        ? { [T3_PI_MCP_EXTENSION_PATH_ENV]: input.extensionPath }
        : {}),
      ...(hasT3Extension && input.runtimeMode !== undefined
        ? {
            [T3_PI_RUNTIME_MODE_ENV]: stepCode
              ? "full-access"
              : input.runtimeMode === "auto"
                ? "approval-required"
                : input.runtimeMode,
          }
        : {}),
      ...(hasT3Mcp && input.mcpSession !== undefined
        ? {
            [T3_MCP_URL_ENV]: input.mcpSession.endpoint,
            [T3_MCP_BEARER_ENV]: bearerTokenFromAuthorizationHeader(
              input.mcpSession.authorizationHeader,
            ),
          }
        : {}),
      ...(hasT3Mcp && input.userMcpFile ? { [T3_PI_USER_MCP_ENV]: input.userMcpFile } : {}),
      ...(hasT3Mcp && input.isSubagent ? { [T3_PI_SUBAGENT_ENV]: "1" } : {}),
      ...(input.subagentsOff === true ? { [T3_SUBAGENTS_OFF_ENV]: "1" } : {}),
      ...(hasT3Mcp && input.instructions ? { [T3_PI_INSTRUCTIONS_ENV]: input.instructions } : {}),
      ...(hasT3Mcp && input.lowTokens === true ? { [T3_PI_TOKENS_LOW_ENV]: "1" } : {}),
    },
    hasT3Mcp,
  };
}
