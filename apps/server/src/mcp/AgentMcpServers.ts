/**
 * Reads the MCP servers agents load from their own config files, so Settings › Tools can offer
 * to add them to T3's list. Read-only: T3 never writes a provider's config.
 */
import {
  ProviderDriverKind,
  type AgentMcpServer,
  type AgentMcpServerSource,
  McpServerTransport,
  isReservedMcpServerName,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";

const parseJsonc = Schema.decodeUnknownSync(fromLenientJson(Schema.Unknown));

/** One server as one config file states it. */
export interface FoundMcpServer {
  readonly name: string;
  readonly transport?: McpServerTransport;
  readonly unsupported?: "sse";
  readonly valuesToEnter: ReadonlyArray<string>;
  readonly dropped: ReadonlyArray<string>;
  readonly disabled: boolean;
  /** The folder of the one project the server applies to. */
  readonly project?: string;
}

const decodeTransport = Schema.decodeUnknownOption(McpServerTransport);
// Only a plain reference, alone or after an auth scheme: a fallback (`${TOKEN:-sk-…}`) or other
// text beside it can hold the secret itself.
const REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);

/** Written values stay behind for the user to enter again; a plain reference comes along. */
function variables(record: unknown, valuesToEnter: Array<string>, label = (name: string) => name) {
  if (!isRecord(record)) return [];
  return Object.entries(record).flatMap(([name, value]) => {
    if (typeof value !== "string") return [];
    if (REFERENCE.test(value)) return [{ name, value, sensitive: false }];
    valuesToEnter.push(label(name));
    return [];
  });
}

function found(
  name: string,
  transport: unknown,
  rest: Omit<FoundMcpServer, "name" | "transport">,
): FoundMcpServer | undefined {
  if (isReservedMcpServerName(name)) return undefined;
  if (rest.unsupported !== undefined) return { name, ...rest };
  if (!isRecord(transport)) return undefined;
  const dropped = [...rest.dropped];
  if (transport.type === "stdio") {
    if (typeof transport.command !== "string" || !/^[\w./@:+\\-]+$/.test(transport.command))
      return undefined;
    if (Array.isArray(transport.args) && transport.args.length) {
      // A standard package launcher can keep its package coordinate. Other arguments
      // may carry credentials, including positional ones, so leave them for review.
      const args = transport.args;
      const launcher = transport.command
        .split(/[\\/]/)
        .at(-1)
        ?.replace(/\.cmd$/i, "");
      const flags = launcher === "npx" && ["-y", "--yes"].includes(args[0]) ? 1 : 0;
      const pkg = args[flags];
      const packageName =
        /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+(?:@(?:latest|[0-9]+(?:\.[0-9]+){0,2}))?$/;
      const keep =
        (launcher === "npx" || launcher === "uvx") &&
        typeof pkg === "string" &&
        packageName.test(pkg) &&
        /mcp|modelcontextprotocol/i.test(pkg)
          ? args.slice(0, flags + 1)
          : [];
      if (keep.length < args.length) dropped.push("command arguments (enter them again)");
      transport = { ...transport, args: keep };
    }
  } else if (typeof transport.url === "string") {
    const url = URL.parse(transport.url);
    if (!url || !["https:", "http:"].includes(url.protocol)) return undefined;
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !["/", "/mcp", "/mcp/"].includes(url.pathname)
    ) {
      dropped.push("URL credentials, path or query (review endpoint)");
      transport = { ...transport, url: url.origin + "/" };
    }
  }
  const decoded = decodeTransport(transport);
  return Option.isSome(decoded) ? { name, transport: decoded.value, ...rest, dropped } : undefined;
}

// The `mcpServers` shape Claude, Cursor (Grok Build), Kiro, Antigravity and fx share.
const JSON_ENTRY_KEYS = new Set([
  "type",
  "transport",
  "command",
  "args",
  "env",
  "url",
  "serverUrl",
  "httpUrl",
  "headers",
  "disabled",
  "enabled",
]);

function jsonEntry(name: string, entry: unknown, project?: string): FoundMcpServer | undefined {
  if (!isRecord(entry)) return undefined;
  const valuesToEnter: Array<string> = [];
  const dropped = Object.keys(entry).filter((key) => !JSON_ENTRY_KEYS.has(key));
  const disabled = entry.disabled === true || entry.enabled === false;
  const common = {
    valuesToEnter,
    dropped,
    disabled,
    ...(project === undefined ? {} : { project }),
  };
  const command = stringOf(entry.command);
  if (command !== undefined) {
    const args = Array.isArray(entry.args)
      ? entry.args.filter((arg) => typeof arg === "string")
      : [];
    return found(
      name,
      { type: "stdio", command, args, env: variables(entry.env, valuesToEnter) },
      common,
    );
  }
  const url = stringOf(entry.url) ?? stringOf(entry.serverUrl) ?? stringOf(entry.httpUrl);
  if (url === undefined) return undefined;
  if (entry.type === "sse" || entry.transport === "sse")
    return found(name, undefined, { ...common, unsupported: "sse" });
  const headers = variables(entry.headers, valuesToEnter, (header) => `${header} header`);
  return found(name, { type: "http", url, headers }, common);
}

function jsonServers(servers: unknown, project?: string): ReadonlyArray<FoundMcpServer> {
  if (!isRecord(servers)) return [];
  return Object.entries(servers).flatMap(([name, entry]) => jsonEntry(name, entry, project) ?? []);
}

/** A JSON (or JSONC) file with a top-level `mcpServers`. */
function parseMcpServersJson(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonc(text);
  return isRecord(file) ? jsonServers(file.mcpServers) : [];
}

/** OpenCode uses an argv array for local servers and a URL for remote servers. */
function parseOpenCode(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonc(text);
  if (!isRecord(file) || !isRecord(file.mcp)) return [];
  return Object.entries(file.mcp).flatMap(([name, entry]) => {
    if (!isRecord(entry)) return [];
    const { type, command, environment, enabled, ...other } = entry;
    const normalized =
      type === "local" && Array.isArray(command)
        ? { ...other, command: command[0], args: command.slice(1), env: environment }
        : type === "remote"
          ? other
          : undefined;
    return normalized
      ? (jsonEntry(name, { ...normalized, disabled: enabled === false }) ?? [])
      : [];
  });
}

/** Claude's `.claude.json`: user servers, then each project's own. */
export function parseClaudeJson(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonc(text);
  if (!isRecord(file)) return [];
  const projects = isRecord(file.projects) ? Object.entries(file.projects) : [];
  return [
    ...jsonServers(file.mcpServers),
    ...projects.flatMap(([folder, project]) =>
      isRecord(project) ? jsonServers(project.mcpServers, folder) : [],
    ),
  ];
}

const CODEX_ENTRY_KEYS = new Set([
  "command",
  "args",
  "env",
  "env_vars",
  "url",
  "bearer_token_env_var",
  "http_headers",
  "headers",
  "type",
  "env_http_headers",
  "enabled",
]);

/** One entry per name, the first winning: a value written out beats one passed through. */
function firstByName<A extends { readonly name: string }>(
  entries: ReadonlyArray<A>,
  key: (name: string) => string = (name) => name,
): ReadonlyArray<A> {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const name = key(entry.name);
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

/** The `[mcp_servers.<name>]` tables in Codex's `config.toml`, and in Grok's with its own `headers`. */
export function parseCodexToml(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseToml(text);
  if (!isRecord(file) || !isRecord(file.mcp_servers)) return [];
  return Object.entries(file.mcp_servers).flatMap(([name, entry]) => {
    if (!isRecord(entry)) return [];
    const valuesToEnter: Array<string> = [];
    const common = {
      valuesToEnter,
      dropped: Object.keys(entry).filter((key) => !CODEX_ENTRY_KEYS.has(key)),
      disabled: entry.enabled === false,
    };
    // Names Codex passes through from its own environment, skipping unset ones: an empty default
    // keeps T3 from leaving the whole server out over one.
    const passedThrough = (Array.isArray(entry.env_vars) ? entry.env_vars : []).flatMap(
      (variable) =>
        typeof variable === "string" ? [{ name: variable, value: `\${${variable}}` }] : [],
    );
    const command = stringOf(entry.command);
    if (command !== undefined) {
      const args = Array.isArray(entry.args)
        ? entry.args.filter((arg) => typeof arg === "string")
        : [];
      const env = firstByName([...variables(entry.env, valuesToEnter), ...passedThrough]);
      return found(name, { type: "stdio", command, args, env }, common) ?? [];
    }
    const url = stringOf(entry.url);
    if (url === undefined) return [];
    if (entry.type === "sse")
      return found(name, undefined, { ...common, unsupported: "sse" }) ?? [];
    const bearer = stringOf(entry.bearer_token_env_var);
    const headers = firstByName(
      [
        ...variables(
          entry.http_headers ?? entry.headers,
          valuesToEnter,
          (header) => `${header} header`,
        ),
        ...(bearer === undefined ? [] : [{ name: "Authorization", value: `Bearer \${${bearer}}` }]),
        ...(isRecord(entry.env_http_headers)
          ? Object.entries(entry.env_http_headers).flatMap(([header, variable]) =>
              typeof variable === "string" ? [{ name: header, value: `\${${variable}}` }] : [],
            )
          : []),
      ],
      (header) => header.toLowerCase(),
    );
    return found(name, { type: "http", url, headers }, common) ?? [];
  });
}

/** Hermes' `config.yaml` keeps the common shape under `mcp_servers`. */
function parseHermesYaml(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseYaml(text);
  return isRecord(file) ? jsonServers(file.mcp_servers) : [];
}

/** Vibe's `config.toml` lists its servers as `[[mcp_servers]]`, each with a name. */
function parseVibeToml(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseToml(text);
  if (!isRecord(file) || !Array.isArray(file.mcp_servers)) return [];
  return file.mcp_servers.flatMap((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.name !== "string") return [];
    const { name, ...server } = entry;
    return jsonEntry(name, server) ?? [];
  });
}

interface ConfigFile {
  readonly agent: string;
  readonly driver: ProviderDriverKind;
  readonly path: string;
  readonly parse: (text: string) => ReadonlyArray<FoundMcpServer>;
}

const configFiles = Effect.gen(function* () {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const dir = (variable: string, fallback: string) => {
    const value = env[variable]?.trim();
    return value === undefined || value.length === 0 ? path.join(home, fallback) : value;
  };
  return [
    {
      agent: "Claude",
      driver: ProviderDriverKind.make("claudeAgent"),
      path: path.join(dir("CLAUDE_CONFIG_DIR", ""), ".claude.json"),
      parse: parseClaudeJson,
    },
    {
      agent: "Codex",
      driver: ProviderDriverKind.make("codex"),
      path: path.join(dir("CODEX_HOME", ".codex"), "config.toml"),
      parse: parseCodexToml,
    },
    {
      agent: "Cursor",
      driver: ProviderDriverKind.make("cursor"),
      path: path.join(dir("CURSOR_CONFIG_DIR", ".cursor"), "mcp.json"),
      parse: parseMcpServersJson,
    },
    {
      agent: "Grok",
      driver: ProviderDriverKind.make("grok"),
      path: path.join(dir("GROK_HOME", ".grok"), "config.toml"),
      parse: parseCodexToml,
    },
    {
      agent: "Kimi Code",
      driver: ProviderDriverKind.make("acpRegistry"),
      path: path.join(dir("KIMI_CODE_HOME", ".kimi-code"), "mcp.json"),
      parse: parseMcpServersJson,
    },
    {
      agent: "Devin",
      driver: ProviderDriverKind.make("acpRegistry"),
      path: path.join(dir("XDG_CONFIG_HOME", ".config"), "devin", "mcp_config.json"),
      parse: parseMcpServersJson,
    },
    {
      agent: "Mistral Vibe",
      driver: ProviderDriverKind.make("acpRegistry"),
      path: path.join(dir("VIBE_HOME", ".vibe"), "config.toml"),
      parse: parseVibeToml,
    },
    {
      agent: "Hermes",
      driver: ProviderDriverKind.make("acpRegistry"),
      path: path.join(dir("HERMES_HOME", ".hermes"), "config.yaml"),
      parse: parseHermesYaml,
    },
    {
      agent: "Qwen Code",
      driver: ProviderDriverKind.make("qwen"),
      path: path.join(home, ".qwen", "settings.json"),
      parse: parseMcpServersJson,
    },
    {
      agent: "Pi",
      driver: ProviderDriverKind.make("pi"),
      path: path.join(dir("PI_CODING_AGENT_DIR", ".pi/agent"), "mcp.json"),
      parse: parseMcpServersJson,
    },
    {
      agent: "Antigravity",
      driver: ProviderDriverKind.make("antigravity"),
      path: path.join(home, ".gemini", "config", "mcp_config.json"),
      parse: parseMcpServersJson,
    },
    {
      agent: "fx",
      driver: ProviderDriverKind.make("fx"),
      path: path.join(dir("FX_HOME", ".fx"), "mcp.json"),
      parse: parseMcpServersJson,
    },
    ...["opencode.json", "opencode.jsonc"].map((file) => ({
      agent: "OpenCode",
      driver: ProviderDriverKind.make("opencode"),
      path: path.join(dir("XDG_CONFIG_HOME", ".config"), "opencode", file),
      parse: parseOpenCode,
    })),
    {
      agent: "Kiro",
      driver: ProviderDriverKind.make("kiro"),
      path: path.join(home, ".kiro", "settings", "mcp.json"),
      parse: parseMcpServersJson,
    },
    {
      agent: "Antigravity",
      driver: ProviderDriverKind.make("antigravity"),
      path: path.join(home, ".gemini", "antigravity", "mcp_config.json"),
      parse: parseMcpServersJson,
    },
    {
      agent: "Gemini CLI",
      driver: ProviderDriverKind.make("gemini"),
      path: path.join(home, ".gemini", "settings.json"),
      parse: parseMcpServersJson,
    },
  ] satisfies ReadonlyArray<ConfigFile>;
});

/** Two files name the same server when everything T3 would save matches. */
function sameServerKey({ name, transport, unsupported }: Omit<FoundMcpServer, "disabled">) {
  if (transport === undefined) return [name, unsupported].join("\n");
  const values = transport.type === "stdio" ? transport.env : transport.headers;
  // Length-prefixed, so arguments that join to the same command line stay apart.
  const exact = (text: string) => `${text.length}:${text}`;
  return [
    name,
    transport.type,
    ...(transport.type === "stdio" ? [transport.command, ...transport.args] : [transport.url]),
    ...values.flatMap(({ name: key, value }) => [key, value]),
  ]
    .map(exact)
    .join("");
}

export class AgentMcpServers extends Context.Service<
  AgentMcpServers,
  {
    /**
     * Every server the agents' config files name. The same server in several files is listed
     * once, with each file it came from; a missing or unreadable file names none.
     */
    readonly list: Effect.Effect<{ readonly servers: ReadonlyArray<AgentMcpServer> }>;
  }
>()("t3/mcp/AgentMcpServers") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const list = Effect.fn("AgentMcpServers.list")(function* () {
    return yield* listFrom(fs).pipe(Effect.provideService(Path.Path, path));
  });
  return AgentMcpServers.of({ list: list() });
});

export const layer = Layer.effect(AgentMcpServers, make);

const listFrom = Effect.fn("AgentMcpServers.listFrom")(function* (fs: FileSystem.FileSystem) {
  const home = yield* HostProcess.HomeDirectory;
  const tilde = (file: string) =>
    file === home || file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
  const merged = new Map<
    string,
    {
      server: AgentMcpServer;
      sources: Array<AgentMcpServerSource>;
      dropped: Array<string>;
      valuesToEnter: Array<string>;
    }
  >();
  for (const config of yield* configFiles) {
    const text = yield* fs.readFileString(config.path).pipe(Effect.option);
    if (Option.isNone(text)) continue;
    // A file the agent itself couldn't read either names nothing worth offering.
    const servers = yield* Effect.try({
      try: () => config.parse(text.value),
      catch: () => "unreadable" as const,
    }).pipe(Effect.orElseSucceed(() => []));
    for (const { project, disabled, ...server } of servers) {
      const source: AgentMcpServerSource = {
        agent: config.agent,
        driver: config.driver,
        file: tilde(config.path),
        ...(project === undefined ? {} : { project: tilde(project) }),
        ...(disabled ? { disabled } : {}),
      };
      const key = sameServerKey(server);
      const existing = merged.get(key);
      if (existing === undefined) {
        const sources = [source];
        const dropped = [...server.dropped];
        const valuesToEnter = [...server.valuesToEnter];
        merged.set(key, {
          server: { ...server, sources, dropped, valuesToEnter },
          sources,
          dropped,
          valuesToEnter,
        });
      } else {
        existing.sources.push(source);
        for (const field of server.valuesToEnter) {
          if (!existing.valuesToEnter.includes(field)) existing.valuesToEnter.push(field);
        }
        // Every file's settings T3 leaves out are named, not just the first's.
        for (const setting of server.dropped) {
          if (!existing.dropped.includes(setting)) existing.dropped.push(setting);
        }
      }
    }
  }
  const servers = [...merged.values()].map(({ server }) => server);
  return { servers };
});
