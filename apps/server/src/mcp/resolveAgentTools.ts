// @effect-diagnostics-next-line nodeBuiltinImport:off -- Compare session configurations without retaining credential values in a fingerprint.
import * as NodeCrypto from "node:crypto";
import {
  type AgentToolsList,
  type AgentToolsMcpServer,
  type AgentToolsSkill,
  McpServerName,
  mcpServerTransportSummary,
  type ProjectId,
  type ProviderInstanceId,
  type ResolvedMcpServer,
  type ServerProvider,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import { applyThreadToolOverrides, isSkillDisabled } from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import * as Schema from "effect/Schema";
import type { McpProviderSessionTools } from "@t3tools/provider-core/server/mcpSession";

const isUserServer = Schema.is(McpServerName);

export function providerReadsSkillSwitches(driver: string) {
  return driver === "claudeAgent" || driver === "codex" || driver === "opencode";
}

function serversOf(
  effective: Pick<ServerSettings, "mcpServers">,
): ReadonlyArray<ResolvedMcpServer> {
  return Object.entries(effective.mcpServers)
    .filter(([name, server]) => server.enabled && isUserServer(name))
    .map(([name, server]) => ({ name, transport: server.transport }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

/** The servers that are on for a thread, or for a new one without overrides. */
export function enabledMcpServers(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides: ThreadToolOverrides | undefined,
) {
  return serversOf(
    applyThreadToolOverrides(resolveProjectSettings(settings, projectId).settings, threadOverrides),
  );
}

/** The fingerprint covers enabled servers and the switches the driver reads, including rotated credentials. */
export function resolveAgentTools(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides: ThreadToolOverrides | undefined,
  driver: string,
): McpProviderSessionTools {
  const effective = applyThreadToolOverrides(
    resolveProjectSettings(settings, projectId).settings,
    threadOverrides,
  );
  return agentTools(
    serversOf(effective),
    providerReadsSkillSwitches(driver) ? effective.disabledSkills : [],
  );
}

export function agentTools(
  servers: ReadonlyArray<ResolvedMcpServer>,
  skills: ReadonlyArray<string>,
): McpProviderSessionTools {
  const disabledSkills = [...new Set(skills)].toSorted();
  // A fresh one-use process grant must not force a warm agent to restart.
  // The stable prefix already covers the approved target and key revision.
  const stable = servers.map((s) =>
    s.transport.type === "stdio" && s.transport.env.some((e) => e.name === "SSHCODE_MCP_LAUNCH")
      ? {
          ...s,
          transport: {
            ...s.transport,
            env: s.transport.env.map((e) =>
              e.name === "SSHCODE_MCP_LAUNCH" ? { ...e, value: e.value.split(":")[0] } : e,
            ),
          },
        }
      : s,
  );
  const fingerprint =
    servers.length === 0 && disabledSkills.length === 0
      ? ""
      : NodeCrypto.createHash("sha256")
          .update(JSON.stringify({ servers: stable, disabledSkills }))
          .digest("hex");
  return { servers, disabledSkills, fingerprint };
}

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

/**
 * What a thread's sessions get, for a client to show. Skills come from the
 * providers' own scans; one a provider's config already turns off is left out,
 * since T3 can only add "off" rules.
 */
export function listAgentTools(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The folder the thread's agents work in; its scanned skills replace the machine's, as in the composer. */
  readonly cwd?: string | undefined;
}): AgentToolsList {
  const project = resolveProjectSettings(input.settings, input.projectId).settings;
  const effective = applyThreadToolOverrides(project, input.overrides);
  const projectEntries =
    input.projectId === null
      ? undefined
      : input.settings.projectSettingsOverrides[input.projectId]?.mcpServers;
  const mcpServers = Object.entries(project.mcpServers)
    .map(([name, server]): AgentToolsMcpServer => {
      const own = projectEntries !== undefined && Object.hasOwn(projectEntries, name);
      return {
        name,
        summary: mcpServerTransportSummary(server.transport),
        definedBy: own && projectEntries[name]!.transport !== undefined ? "project" : "settings",
        settingsEnabled: server.enabled,
        enabled: effective.mcpServers[name]!.enabled,
      };
    })
    .toSorted(byName);
  const skills = new Map<
    string,
    { name: string; description?: string; providers: ProviderInstanceId[] }
  >();
  for (const provider of input.providers) {
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
    for (const skill of workspace?.skills ?? provider.skills) {
      if (!skill.enabled) continue;
      const key = skill.name.toLowerCase();
      const entry = skills.get(key) ?? {
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        providers: [],
      };
      if (!entry.providers.includes(provider.instanceId)) entry.providers.push(provider.instanceId);
      skills.set(key, entry);
    }
  }
  return {
    mcpServers,
    ...(input.overrides === undefined ? {} : { overrides: input.overrides }),
    skills: [...skills.values()]
      .map((skill): AgentToolsSkill => ({
        ...skill,
        settingsEnabled: !isSkillDisabled(project.disabledSkills, skill.name),
        enabled: !isSkillDisabled(effective.disabledSkills, skill.name),
      }))
      .toSorted(byName),
  };
}
