import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  addsChatToolOptIn,
  McpServerConfig,
  McpServerName,
  suggestMcpServerName,
} from "./mcpServers.ts";
import { ServerSettingsPatch, requiredScopesForServerSettingsPatch } from "./settings.ts";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "./auth.ts";
import { ProjectId } from "./baseSchemas.ts";

const isServerName = Schema.is(McpServerName);
const decodeConfig = Schema.decodeUnknownExit(McpServerConfig);

describe("managed MCP servers", () => {
  it("compares skill opt-ins with the same case matching as the provider", () => {
    expect(
      addsChatToolOptIn({ skills: { Review: true } }, { skills: { review: true, docs: false } }),
    ).toBe(false);
    expect(
      addsChatToolOptIn(
        { skills: { Review: true, review: false } },
        { skills: { review: false, Review: true } },
      ),
    ).toBe(true);
  });
  it("reserves the built-in servers and requires provider management for launch commands", () => {
    for (const name of [
      "t3-code",
      "T3-Code-helper",
      "t3-codex",
      "t3_code",
      "t3u-chat",
      "docs_",
      "docs__extra",
    ])
      expect(isServerName(name)).toBe(false);
    for (const base of [
      "docs",
      "t3",
      "t3-code",
      "t3_code",
      "docs-v2",
      "reports_web",
      "a".repeat(47),
    ]) {
      for (const suffix of ["", "_", "__", "_v2", "-123"]) {
        const candidate = base + suffix;
        if (isServerName(candidate)) {
          expect(("mcp__" + candidate + "__run").split("__")[1]).toBe(candidate);
          expect(("mcp__" + candidate + "__run").startsWith("mcp__t3-code__")).toBe(false);
        }
        expect(isServerName(suggestMcpServerName(candidate, new Set([candidate])))).toBe(true);
      }
    }
    const decodePatch = Schema.decodeUnknownExit(ServerSettingsPatch);
    expect(decodePatch({ mcpServers: { docs__other: null } })._tag).toBe("Failure");
    expect(
      decodePatch({
        projectSettingsOverrides: {
          fixture: { mcpServers: { "t3-code-private": { enabled: true } } },
        },
      })._tag,
    ).toBe("Failure");
    expect(isServerName("t3-code-direct")).toBe(false);
    expect(requiredScopesForServerSettingsPatch({ mcpServers: { docs: null } })).toContain(
      AuthProvidersManageScope,
    );
  });

  it("requires providers:manage for deleting, renaming, disabling, or clearing project MCP servers", () => {
    const projectId = ProjectId.make("project-1");
    const ownServer = {
      enabled: true,
      transport: { type: "stdio" as const, command: "example", args: [], env: [] },
    };

    // Deleting a project MCP server via projectMcpServerEdit (no transport in patch).
    expect(
      requiredScopesForServerSettingsPatch({
        projectSettingsOverrideKeys: ["mcpServers"],
        projectMcpServerEdit: { name: "own" },
        projectSettingsOverrides: { [projectId]: { mcpServers: {} } },
      }),
    ).toContain(AuthProvidersManageScope);

    // Renaming a project MCP server via projectMcpServerEdit (no transport in patch).
    expect(
      requiredScopesForServerSettingsPatch({
        projectSettingsOverrideKeys: ["mcpServers"],
        projectMcpServerEdit: { from: "own", name: "renamed", only: "none" },
        projectSettingsOverrides: { [projectId]: { mcpServers: { renamed: { enabled: true } } } },
      }),
    ).toContain(AuthProvidersManageScope);

    // Toggling enabled on a project-owned server via projectMcpServerEdit.
    expect(
      requiredScopesForServerSettingsPatch({
        projectSettingsOverrideKeys: ["mcpServers"],
        projectMcpServerEdit: { name: "own", only: "enabled" },
        projectSettingsOverrides: { [projectId]: { mcpServers: { own: { enabled: false } } } },
      }),
    ).toContain(AuthProvidersManageScope);

    // Clearing the entire project mcpServers map without projectMcpServerEdit.
    expect(
      requiredScopesForServerSettingsPatch({
        projectSettingsOverrideKeys: ["mcpServers"],
        projectSettingsOverrides: { [projectId]: { mcpServers: {} } },
      }),
    ).toContain(AuthProvidersManageScope);

    // Switching an inherited server on/off remains a plain setting when no project-owned server matches.
    expect(
      requiredScopesForServerSettingsPatch({
        projectSettingsOverrideKeys: ["mcpServers"],
        projectMcpServerEdit: { name: "inherited", only: "inherited" },
        projectSettingsOverrides: {
          [projectId]: { mcpServers: { inherited: { enabled: false } } },
        },
      }),
    ).toEqual([AuthSettingsWriteScope]);

    // Clearing a whole project override that holds an owned MCP server or scripts requires those grants.
    const current = {
      projectSettingsOverrides: {
        [projectId]: {
          mcpServers: { own: ownServer },
          defaultProjectScripts: [
            {
              id: "setup",
              name: "Setup",
              command: "echo ok",
              icon: "play" as const,
              runOnWorktreeCreate: true,
            },
          ],
        },
      },
      projectScriptOverrides: {
        [projectId]: [
          {
            id: "setup",
            name: "Setup",
            command: "echo ok",
            icon: "play" as const,
            runOnWorktreeCreate: true,
          },
        ],
      },
    };
    const nullWipe = requiredScopesForServerSettingsPatch(
      { projectSettingsOverrides: { [projectId]: null } },
      current,
    );
    expect(nullWipe).toContain(AuthProvidersManageScope);
    expect(nullWipe).toContain(AuthOrchestrationOperateScope);

    // Spoofing only: "inherited" against an existing project-owned server requires providers:manage.
    expect(
      requiredScopesForServerSettingsPatch(
        {
          projectSettingsOverrideKeys: ["mcpServers"],
          projectMcpServerEdit: { name: "own", only: "inherited" },
          projectSettingsOverrides: { [projectId]: { mcpServers: {} } },
        },
        current,
      ),
    ).toContain(AuthProvidersManageScope);

    // Clearing normal overrides on a project without owned MCP servers or scripts stays settings:write.
    const plainCurrent = {
      projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
      projectScriptOverrides: {},
    };
    expect(
      requiredScopesForServerSettingsPatch(
        { projectSettingsOverrides: { [projectId]: null } },
        plainCurrent,
      ),
    ).toEqual([AuthSettingsWriteScope]);
  });
  it("accepts references and rejects literal credentials in headers, environment and OAuth", () => {
    const accepts = (transport: unknown) => decodeConfig({ transport })._tag === "Success";
    for (const value of ["${TOKEN}", "${env:TOKEN}", "{{TOKEN}}", "Bearer ${TOKEN}"]) {
      expect(
        accepts({
          type: "http",
          url: "https://example.org/mcp",
          headers: [{ name: "Authorization", value }],
        }),
      ).toBe(true);
    }
    for (const value of ["fixture-token", "Bearer fixture-token", "${TOKEN:-fixture-token}"]) {
      expect(
        accepts({
          type: "http",
          url: "https://example.org",
          headers: [{ name: "Authorization", value }],
        }),
      ).toBe(false);
      expect(
        accepts({
          type: "http",
          url: "https://example.org",
          oauth: { clientId: "fixture-client", clientSecret: { value } },
        }),
      ).toBe(false);
      expect(accepts({ type: "stdio", command: "example", env: [{ name: "TOKEN", value }] })).toBe(
        false,
      );
    }
    expect(accepts({ type: "stdio", command: "fixture", args: ["--api-key", "example"] })).toBe(
      false,
    );
    expect(accepts({ type: "stdio", command: "fixture", args: ["{{TOKEN}}"] })).toBe(false);
    expect(accepts({ type: "http", url: "https://user:fixture@example.org/" })).toBe(false);
  });
});
