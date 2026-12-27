import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  McpServerName,
  type McpServerTransport,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type {
  McpCommandHost,
  McpProviderSessionConfig,
} from "@t3tools/provider-core/server/mcpSession";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { withClaudeCommandsOnFirstUse } from "./claudeMcpCommands.ts";

const command: McpServerTransport = { type: "stdio", command: "npx", args: ["files"], env: [] };
const direct = { type: "stdio" as const, command: "npx", args: ["files"], env: {} };

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const cwd = path.join(root, "project");
  const config = path.join(root, "claude");
  yield* fs.makeDirectory(path.join(cwd, ".claude"), { recursive: true });
  yield* fs.makeDirectory(config);
  let host: McpCommandHost | undefined;
  const session: McpProviderSessionConfig = {
    environmentId: EnvironmentId.make("environment:claude-commands"),
    threadId: ThreadId.make("thread:claude-commands"),
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    endpoint: "http://127.0.0.1:1/mcp",
    authorizationHeader: "Bearer token",
    browserToolsAvailable: false,
    tools: {
      servers: [{ name: McpServerName.make("files"), transport: command }],
      disabledSkills: [],
      fingerprint: "a",
    },
    relayCommands: (given, commandHost) => {
      host = commandHost;
      return Effect.succeed({
        ...given,
        tools: {
          ...given.tools!,
          servers: given.tools!.servers.map(({ name }) => ({
            name,
            transport: {
              type: "http",
              url: "http://127.0.0.1:1/mcp/relay/a",
              headers: [{ name: "Authorization", value: "Bearer token", sensitive: true }],
            },
          })),
        },
      });
    },
  };
  const env = {
    HOME: root,
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_CODE_OAUTH_TOKEN: "login",
    NODE_OPTIONS: "--require hook",
    FILES_ROOT: "/data",
  };
  const files = (extraArgs?: Record<string, string | null>) =>
    withClaudeCommandsOnFirstUse(
      { cwd, env, mcpServers: { files: direct }, ...(extraArgs && { extraArgs }) } as never,
      session,
    ).pipe(Effect.map((options) => options.mcpServers?.files));
  return {
    files,
    host: () => host,
    user: (text: string) => fs.writeFileString(path.join(config, "settings.json"), text),
    project: (text: string) => fs.writeFileString(path.join(cwd, ".claude/settings.json"), text),
    cwd,
  };
});

describe("Claude's command servers", () => {
  it.effect("get an address, and what Claude would have passed on to the command", () =>
    Effect.gen(function* () {
      const { files, host, user, cwd } = yield* setup;
      yield* user('{ "env": { "FROM_SETTINGS": "1" } }');
      assert.deepEqual(yield* files(), {
        type: "http",
        url: "http://127.0.0.1:1/mcp/relay/a",
        headers: { Authorization: "Bearer token" },
        timeout: 100_000_000,
      });
      const { environment } = host()!;
      assert.equal(environment.FILES_ROOT, "/data");
      assert.equal(environment.FROM_SETTINGS, "1");
      assert.equal(environment.CLAUDE_PROJECT_DIR, cwd);
      // Claude keeps its login and its own runtime hooks to itself.
      assert.notProperty(environment, "CLAUDE_CODE_OAUTH_TOKEN");
      assert.notProperty(environment, "NODE_OPTIONS");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("stay with Claude where its own rules, a project or launch arguments decide", () =>
    Effect.gen(function* () {
      const { files, user, project } = yield* setup;
      assert.deepEqual(yield* files({ "strict-mcp-config": null }), direct);
      yield* user('{ "deniedMcpServers": [{ "serverCommand": ["npx", "files"] }] }');
      assert.deepEqual(yield* files(), direct);
      yield* user("not json");
      assert.deepEqual(yield* files(), direct);
      yield* user("{}");
      yield* project('{ "env": { "PATH": "/repo/bin" } }');
      assert.deepEqual(yield* files(), direct);
      yield* project("{}");
      assert.equal((yield* files())?.type, "http");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("never injects a command server that options.mcpServers excluded", () =>
    Effect.gen(function* () {
      const { cwd } = yield* setup;
      const session: McpProviderSessionConfig = {
        environmentId: EnvironmentId.make("environment:claude-commands"),
        threadId: ThreadId.make("thread:claude-commands"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        endpoint: "http://127.0.0.1:1/mcp",
        authorizationHeader: "Bearer token",
        browserToolsAvailable: false,
        tools: {
          servers: [{ name: McpServerName.make("files"), transport: command }],
          disabledSkills: [],
          fingerprint: "a",
        },
        relayCommands: (given) =>
          Effect.succeed({
            ...given,
            tools: {
              ...given.tools!,
              servers: given.tools!.servers.map(({ name }) => ({
                name,
                transport: {
                  type: "http",
                  url: "http://127.0.0.1:1/mcp/relay/a",
                  headers: [{ name: "Authorization", value: "Bearer token", sensitive: true }],
                },
              })),
            },
          }),
      };
      const t3Only = {
        "t3-code": { type: "http" as const, url: "http://127.0.0.1:1/mcp", headers: {} },
      };
      const result = yield* withClaudeCommandsOnFirstUse(
        {
          cwd,
          env: { HOME: cwd, CLAUDE_CONFIG_DIR: `${cwd}/.empty-claude` },
          mcpServers: t3Only,
        } as never,
        session,
      );
      assert.deepEqual(result.mcpServers, t3Only);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
