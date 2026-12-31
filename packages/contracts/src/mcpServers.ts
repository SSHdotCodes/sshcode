import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/**
 * MCP servers and skill switches that T3 applies to every provider session.
 *
 * A server here is injected into each session next to the built-in `t3-code`
 * server; T3 never writes a provider's own config files. Servers a provider
 * already loads from its own config keep working untouched.
 */

/**
 * Lowercase letters, digits, `-` and `_`, starting with a letter: the subset
 * every provider accepts as a server key and tool prefix (Claude names tools
 * `mcp__<server>__<tool>`, OpenCode `<server>_<tool>`).
 */
const MCP_SERVER_NAME_PATTERN = /^(?!.*__)[a-z](?:[a-z0-9_-]*[a-z0-9-])?$/;
const MCP_SERVER_NAME_MAX_CHARS = 48;
// OpenCode also normalizes punctuation and assigns per-chat names under t3u-.
export const isReservedMcpServerName = (name: string) => /^(?:t3[-_]code|t3u[-_])/i.test(name);
export const McpServerName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MCP_SERVER_NAME_MAX_CHARS),
  Schema.isPattern(MCP_SERVER_NAME_PATTERN),
  Schema.makeFilter((name) => !isReservedMcpServerName(name)),
);
export type McpServerName = typeof McpServerName.Type;

/** Credential-bearing fields accept a host variable or an all-chats SSHCode API key. */
export const McpCredentialReference = Schema.String.check(
  Schema.isPattern(
    /^(?:(?:Bearer|Basic|Token) )?(?:\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}|\{\{[A-Z_][A-Z0-9_]{0,127}\}\})$/,
  ),
);
export const McpServerVariable = Schema.Struct({
  name: TrimmedNonEmptyString,
  value: McpCredentialReference,
  // Retained for compatibility. Credential fields accept references regardless of this flag.
  sensitive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type McpServerVariable = typeof McpServerVariable.Type;

// Only credential fields are expanded. Command lines and URLs can appear in process lists and provider diagnostics.
const publicField = Schema.makeFilter(
  (value: string) => !value.includes("${") && !value.includes("{{"),
);
const publicArgument = Schema.String.check(
  publicField,
  Schema.makeFilter(
    (value) =>
      !/^--?(?:(?:api[-_]?key|access[-_]?token|(?:auth[-_]?)?token|password|client[-_]?secret|authorization|header)(?:=|$)|H(?:$|[=:]))/i.test(
        value,
      ),
  ),
);
export const McpStdioTransport = Schema.Struct({
  type: Schema.Literal("stdio"),
  command: TrimmedNonEmptyString.check(publicField),
  args: Schema.Array(publicArgument).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  env: Schema.Array(McpServerVariable).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** Starts with every chat instead of with the first call, for one that watches files or opens a port. */
  eager: Schema.optionalKey(Schema.Boolean),
});
export type McpStdioTransport = typeof McpStdioTransport.Type;

/**
 * A client the user registered with the server's OAuth provider, for servers such as Google's
 * that don't let a client register itself. Its secret is kept like a variable's value.
 */
export const McpServerOAuth = Schema.Struct({
  clientId: TrimmedNonEmptyString.check(publicField),
  clientSecret: Schema.optionalKey(
    Schema.Struct({
      value: McpCredentialReference,
      sensitive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
    }),
  ),
});
export type McpServerOAuth = typeof McpServerOAuth.Type;

export const McpHttpTransport = Schema.Struct({
  type: Schema.Literal("http"),
  url: TrimmedNonEmptyString.check(
    publicField,
    Schema.makeFilter((value) => {
      const url = URL.parse(value);
      return (
        !!url &&
        ["https:", "http:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    }),
  ),
  headers: Schema.Array(McpServerVariable).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  oauth: Schema.optionalKey(McpServerOAuth),
});
export type McpHttpTransport = typeof McpHttpTransport.Type;

export const McpServerTransport = Schema.Union([McpStdioTransport, McpHttpTransport]);
export type McpServerTransport = typeof McpServerTransport.Type;

export const McpServerConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  transport: McpServerTransport,
});
export type McpServerConfig = typeof McpServerConfig.Type;

/**
 * One server in a project's overrides. With a transport it adds a server to
 * the project, or replaces the environment's server of the same name. Without
 * one it only switches the inherited server on or off for the project.
 */
export const McpServerProjectOverride = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  transport: Schema.optionalKey(McpServerTransport),
});
export type McpServerProjectOverride = typeof McpServerProjectOverride.Type;

// A filtered Record key can discard an invalid property before validation. Check every key
// on the complete map so a settings write cannot silently lose an entry.
const validServerName = Schema.is(McpServerName);
export const validMcpServerNames = Schema.makeFilter((servers: Readonly<Record<string, unknown>>) =>
  Object.keys(servers).every(validServerName),
);
export const McpServers = Schema.Record(Schema.String, McpServerConfig).check(validMcpServerNames);
export type McpServers = typeof McpServers.Type;

export const McpServerProjectOverrides = Schema.Record(
  Schema.String,
  McpServerProjectOverride,
).check(validMcpServerNames);
export type McpServerProjectOverrides = typeof McpServerProjectOverrides.Type;

/**
 * Skills switched off on the environment, by the name agents invoke them
 * with. A name rather than a path: the same skill is reached through several
 * folders (symlinked into each provider's directory, or a worktree's copy of
 * the repo), and a provider only ever sees one of them.
 */
export const DisabledSkills = ForwardCompatibleArray(TrimmedNonEmptyString);
export type DisabledSkills = typeof DisabledSkills.Type;

/**
 * A project's per-skill switches, keyed by skill name. `true` turns a skill
 * off for the project; `false` turns one the environment disabled back on.
 * An absent name inherits.
 */
export const DisabledSkillsProjectOverride = Schema.Record(TrimmedNonEmptyString, Schema.Boolean);
export type DisabledSkillsProjectOverride = typeof DisabledSkillsProjectOverride.Type;

/**
 * A thread's own switches, by name. `true` turns a server or skill on for the
 * thread even where settings have it off; `false` turns it off. An absent
 * name follows settings, and a name this environment doesn't define is
 * skipped: a thread switches servers, it never defines one.
 */
export const ThreadToolOverrides = Schema.Struct({
  mcpServers: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, Schema.Boolean)),
  skills: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, Schema.Boolean)),
});
export type ThreadToolOverrides = typeof ThreadToolOverrides.Type;

/** A settings grant is needed for a new explicit opt-in; an existing one can stay in a replacement. */
export function addsChatToolOptIn(
  previous: ThreadToolOverrides | undefined,
  next: ThreadToolOverrides,
): boolean {
  if (
    Object.entries(next.mcpServers ?? {}).some(
      ([name, on]) => on && previous?.mcpServers?.[name] !== true,
    )
  ) {
    return true;
  }
  // Skill resolution ignores case and applies the last switch for each spelling.
  const skills = (overrides?: ThreadToolOverrides) =>
    new Map(
      Object.entries(overrides?.skills ?? {}).map(
        ([name, on]) => [name.toLowerCase(), on] as const,
      ),
    );
  const previousSkills = skills(previous);
  for (const [name, on] of skills(next)) {
    if (on && previousSkills.get(name) !== true) return true;
  }
  return false;
}

/** An MCP server as a provider session receives it: secrets materialized, enabled only. */
export interface ResolvedMcpServer {
  readonly name: McpServerName;
  readonly transport: McpServerTransport;
}

/** Variables and headers in the form provider adapters consume. */
export function mcpServerVariableRecord(
  variables: ReadonlyArray<McpServerVariable>,
): Record<string, string> {
  const record: Record<string, string> = {};
  for (const variable of variables) {
    record[variable.name] = variable.value;
  }
  return record;
}

/** Only public connection details belong in chat tool lists. */
export function mcpServerTransportSummary(transport: McpServerTransport): string {
  return transport.type === "stdio" ? transport.command : transport.url;
}

// ── Listing ──────────────────────────────────────────────────────────

export const AgentToolsListInput = Schema.Struct({
  /** Report what this thread's sessions get, its overrides included. */
  threadId: Schema.optional(ThreadId),
  /** Without a thread: what a new thread in this project gets. */
  projectId: Schema.optional(ProjectId),
});
export type AgentToolsListInput = typeof AgentToolsListInput.Type;

export const AgentToolsMcpServer = Schema.Struct({
  name: McpServerName,
  /** Its command line or URL, never a secret. */
  summary: Schema.String,
  definedBy: Schema.Literals(["settings", "project"]),
  /** On before the thread's overrides apply. */
  settingsEnabled: Schema.Boolean,
  /** On for the thread's sessions. */
  enabled: Schema.Boolean,
  /** Why a server that is on stays out of chats here, as the end of a sentence. */
  problem: Schema.optionalKey(Schema.String),
});
export type AgentToolsMcpServer = typeof AgentToolsMcpServer.Type;

export const AgentToolsSkill = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  /** The provider instances whose agents can load it. */
  providers: Schema.Array(ProviderInstanceId),
  settingsEnabled: Schema.Boolean,
  enabled: Schema.Boolean,
});
export type AgentToolsSkill = typeof AgentToolsSkill.Type;

export const AgentToolsList = Schema.Struct({
  overrides: Schema.optionalKey(ThreadToolOverrides),
  mcpServers: Schema.Array(AgentToolsMcpServer),
  skills: Schema.Array(AgentToolsSkill),
});
export type AgentToolsList = typeof AgentToolsList.Type;

export class AgentToolsListError extends Schema.TaggedError<AgentToolsListError>()(
  "AgentToolsListError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** Starts one saved server once, to see whether it works. It need not be switched on. */
export const McpServerCheckInput = Schema.Struct({ name: McpServerName });
export const McpServerCheck = Schema.Struct({
  /** Null when it can't be told outside a chat. */
  works: Schema.NullOr(Schema.Boolean),
  /** One or two short sentences: how many tools it has, or what is wrong. */
  text: Schema.String,
});
export type McpServerCheck = typeof McpServerCheck.Type;

// ── Servers agents configure themselves ─────────────────────────────

/** Where an agent's own config names a server. */
export const AgentMcpServerSource = Schema.Struct({
  /** The agent, as the user knows it: "Claude", "Codex", "Grok Build". */
  agent: Schema.String,
  /** The provider driver that runs that agent, for its icon. */
  driver: ProviderDriverKind,
  /** The config file, with the home folder written as `~`. */
  file: Schema.String,
  /** The folder of the one project the agent loads it in. */
  project: Schema.optionalKey(Schema.String),
  /** Switched off in that agent's config. */
  disabled: Schema.optionalKey(Schema.Boolean),
});
export type AgentMcpServerSource = typeof AgentMcpServerSource.Type;

/**
 * A server an agent loads from its own config, as T3 would save it. Literal credentials stay behind; only reference
 * names can be imported. Missing references are listed in valuesToEnter.
 */
export const AgentMcpServer = Schema.Struct({
  /** Original name from the agent config; Settings suggests an available managed name. */
  name: Schema.String,
  /** Absent when T3 can't run it: `sse` servers predate the HTTP transport T3 speaks. */
  transport: Schema.optionalKey(McpServerTransport),
  unsupported: Schema.optionalKey(Schema.Literal("sse")),
  /** Variables and headers whose written values the user enters again. */
  valuesToEnter: Schema.Array(Schema.String),
  /** Settings T3 keeps no place for, such as a working folder or timeouts. */
  dropped: Schema.Array(Schema.String),
  sources: Schema.Array(AgentMcpServerSource),
  /** Its icon as a small data URL: the one it advertises, else its site's favicon. */
  icon: Schema.optionalKey(Schema.String),
});
export type AgentMcpServer = typeof AgentMcpServer.Type;

export const AgentMcpServers = Schema.Struct({ servers: Schema.Array(AgentMcpServer) });
export type AgentMcpServers = typeof AgentMcpServers.Type;

/** A name T3 accepts for a server an agent named `name`, unused among `taken`. */
export function suggestMcpServerName(name: string, taken: ReadonlySet<string>): string {
  const normalized =
    name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^[^a-z]+/, "")
      .replace(/_+/g, "_")
      .slice(0, MCP_SERVER_NAME_MAX_CHARS)
      .replace(/[-_]+$/, "") || "server";
  const base = isReservedMcpServerName(normalized) ? "server" : normalized;
  const free = (candidate: string) => !taken.has(candidate);
  if (free(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base.slice(0, MCP_SERVER_NAME_MAX_CHARS - String(suffix).length - 1)}-${suffix}`;
    if (free(candidate)) return candidate;
  }
}
