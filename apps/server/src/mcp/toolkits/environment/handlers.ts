import {
  McpServerConfig,
  type McpServerName,
  type McpServerProjectOverride,
  type McpServerVariable,
  OrchestratorMcpFailure,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, refuseRestrictedCaller, unavailable } from "../../threadAccess.ts";
import * as McpServerProblems from "../../mcpServerProblems.ts";
import { enabledMcpServers } from "../../resolveAgentTools.ts";
import { EnvironmentToolkit, McpServerManagementToolkit } from "./tools.ts";

export function preferences(settings: ServerSettings) {
  const {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity,
    sourceControlWritingStyle,
  } = settings;
  const characters = Array.from(sourceControlWritingStyle.customInstructions);
  return {
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: characters.slice(0, 4000).join(""),
      truncated: characters.length > 4000,
    },
  };
}
type McpServerEntry = McpServerConfig | McpServerProjectOverride;

/** MCP servers as `t3_mcp_servers_read` shows them: credential references only. */
function mcpServersView(servers: { readonly [name: string]: McpServerEntry }) {
  const values = (variables: ReadonlyArray<McpServerVariable>) =>
    Object.fromEntries(variables.map((variable) => [variable.name, variable.value]));
  return {
    servers: Object.fromEntries(
      Object.entries(servers).map(([name, { enabled, transport }]) => [
        name,
        transport === undefined
          ? { enabled }
          : transport.type === "stdio"
            ? {
                enabled,
                command: transport.command,
                args: transport.args,
                env: values(transport.env),
                ...(transport.eager ? { eager: true } : {}),
              }
            : {
                enabled,
                url: transport.url,
                headers: values(transport.headers),
                ...(transport.oauth === undefined
                  ? {}
                  : {
                      oauth: {
                        clientId: transport.oauth.clientId,
                        ...(transport.oauth.clientSecret === undefined
                          ? {}
                          : {
                              clientSecret: transport.oauth.clientSecret.value,
                            }),
                      },
                    }),
              },
      ]),
    ),
  };
}

interface McpServerInput {
  readonly enabled?: boolean;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: { readonly [name: string]: string };
  readonly eager?: boolean;
  readonly url?: string;
  readonly headers?: { readonly [name: string]: string };
  readonly oauth?: { readonly clientId: string; readonly clientSecret?: string };
}
const isConfig = Schema.is(McpServerConfig);
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const mcpServerConfig = Effect.fn("EnvironmentToolkit.mcpServerConfig")(function* (
  server: McpServerInput,
) {
  if ((server.command === undefined) === (server.url === undefined)) {
    return yield* invalid("Give either `command` or `url`.");
  }
  if (server.command !== undefined && server.headers !== undefined) {
    return yield* invalid("`headers` go with `url`.");
  }
  if (server.url !== undefined && (server.args !== undefined || server.env !== undefined)) {
    return yield* invalid("`args` and `env` go with `command`.");
  }
  if (server.command !== undefined && server.oauth !== undefined) {
    return yield* invalid("`oauth` goes with `url`.");
  }
  const entries = Object.entries(
    (server.command === undefined ? server.headers : server.env) ?? {},
  );
  const variables = entries.map(([name, value]) => ({ name, value, sensitive: false }));
  const oauth =
    server.oauth === undefined
      ? {}
      : {
          oauth: {
            clientId: server.oauth.clientId,
            ...(server.oauth.clientSecret === undefined
              ? {}
              : { clientSecret: { value: server.oauth.clientSecret, sensitive: false } }),
          },
        };
  const config = {
    enabled: server.enabled ?? true,
    transport:
      server.command === undefined
        ? { type: "http" as const, url: server.url!, headers: variables, ...oauth }
        : {
            type: "stdio" as const,
            command: server.command,
            args: server.args ?? [],
            env: variables,
            ...(server.eager ? { eager: true } : {}),
          },
  } satisfies McpServerConfig;
  if (!isConfig(config))
    return yield* invalid(
      "Use a public command or URL and put credential references in env, headers or the OAuth client secret.",
    );
  return config;
});

/** A project's entry: its own server, or with only `enabled`, a switch on the environment's. */
const projectServerEntry = Effect.fn("EnvironmentToolkit.projectServerEntry")(function* (
  server: McpServerInput,
  inherited: McpServerConfig | undefined,
) {
  if (server.command !== undefined || server.url !== undefined) {
    return yield* mcpServerConfig(server);
  }
  if (
    server.args !== undefined ||
    server.env !== undefined ||
    server.headers !== undefined ||
    server.oauth !== undefined
  ) {
    return yield* invalid(
      "Give `command` or `url`, or only `enabled` to switch the environment's.",
    );
  }
  if (inherited === undefined) {
    return yield* invalid("The environment has no server by that name to switch.");
  }
  return { enabled: server.enabled ?? true } satisfies McpServerProjectOverride;
});

const requireProject = Effect.fn("EnvironmentToolkit.requireProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* invalid("The project was not found.");
});

const access = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* Environment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  return { ...context, descriptor, settings: yield* Settings.ServerSettingsService };
});
export const layer = McpToolAccess.toLayer(EnvironmentToolkit, {
  t3_environment_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { caller, threads, descriptor, settings } = yield* access;
      yield* refuseRestrictedCaller(
        threads,
        caller,
        "Environment details are not available in a linked chat.",
      );
      yield* settings.checkForFileChanges ?? Effect.void;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
        platform: descriptor.platform,
        preferences: preferences(current),
      };
    }),
  ),
  t3_environment_preferences_update: McpToolAccess.writesEnvironment((patch, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const { caller, threads, settings } = yield* access;
        yield* refuseRestrictedCaller(
          threads,
          caller,
          "A linked chat cannot change environment preferences.",
        );
        return preferences(
          yield* settings.updateSettings(patch).pipe(Effect.mapError(unavailable)),
        );
      });
      // A thread caller serializes with its own turn; a client has no thread to lock.
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
});

/** Saved servers, with why chats would start without the one just saved. */
const savedMcpServers = Effect.fn("EnvironmentToolkit.savedMcpServers")(function* (
  servers: { readonly [name: string]: McpServerEntry },
  name: McpServerName,
  settings: ServerSettings,
  projectId?: ProjectId,
) {
  const problems = yield* McpServerProblems.make;
  const notLoaded = (yield* problems(
    enabledMcpServers(settings, projectId ?? null, undefined).filter(
      (server) => server.name === name,
    ),
  )).get(name);
  return { ...mcpServersView(servers), ...(notLoaded === undefined ? {} : { notLoaded }) };
});

export const layerMcpServers = McpToolAccess.toLayer(McpServerManagementToolkit, {
  t3_mcp_servers_read: McpToolAccess.reads(({ projectId }) =>
    Effect.gen(function* () {
      const { settings, caller, threads } = yield* access;
      yield* refuseRestrictedCaller(threads, caller, "A linked chat cannot read MCP settings.");
      yield* settings.checkForFileChanges ?? Effect.void;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      if (projectId === undefined) return mcpServersView(current.mcpServers);
      yield* requireProject(projectId);
      return mcpServersView(current.projectSettingsOverrides[projectId]?.mcpServers ?? {});
    }),
  ),
  t3_mcp_server_update: McpToolAccess.writesEnvironment(({ projectId, name, server }, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        const { caller, threads } = yield* check;
        const { settings } = yield* access;
        yield* refuseRestrictedCaller(threads, caller, "A linked chat cannot change MCP servers.");
        if (projectId !== undefined) {
          yield* requireProject(projectId);
          const saved = yield* settings
            .modifySettings((latest) =>
              Effect.gen(function* () {
                const project = latest.projectSettingsOverrides[projectId];
                const own = project?.mcpServers ?? {};
                const { [name]: _old, ...rest } = own;
                const next =
                  server === null
                    ? rest
                    : {
                        ...rest,
                        [name]: yield* projectServerEntry(server, latest.mcpServers[name]),
                      };
                return {
                  projectSettingsOverrides: { [projectId]: { ...project, mcpServers: next } },
                };
              }),
            )
            .pipe(Effect.mapError(unavailable));
          const own = saved.projectSettingsOverrides[projectId]?.mcpServers ?? {};
          return server === null
            ? mcpServersView(own)
            : yield* savedMcpServers(own, name, saved, projectId);
        }
        const config = server === null ? null : yield* mcpServerConfig(server);
        const patch: { readonly [key in McpServerName]: McpServerConfig | null } = {
          [name]: config,
        };
        const saved = yield* settings
          .updateSettings({ mcpServers: patch })
          .pipe(Effect.mapError(unavailable));
        return server === null
          ? mcpServersView(saved.mcpServers)
          : yield* savedMcpServers(saved.mcpServers, name, saved);
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
});
