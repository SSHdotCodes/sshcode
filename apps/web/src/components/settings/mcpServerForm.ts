import {
  McpServerConfig,
  McpServerName,
  type ProjectSettingsOverrides,
  type McpServerTransport,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const record = (values: ReadonlyArray<{ name: string; value: string }>) =>
  Object.fromEntries(values.map(({ name, value }) => [name, value]));

export function mcpFormText(transport: McpServerTransport): string {
  return JSON.stringify(
    transport.type === "stdio"
      ? {
          command: transport.command,
          args: transport.args,
          env: record(transport.env),
          ...(transport.eager && { eager: true }),
        }
      : {
          url: transport.url,
          headers: record(transport.headers),
          ...(transport.oauth && {
            oauth: {
              clientId: transport.oauth.clientId,
              clientSecret: transport.oauth.clientSecret?.value,
            },
          }),
        },
    null,
    2,
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isServerName = Schema.is(McpServerName);
const decodeConfig = Schema.decodeUnknownSync(McpServerConfig);

export function readMcpForm(name: string, text: string, enabled: boolean): McpServerConfig {
  if (!isServerName(name))
    throw new Error(
      "Use a lowercase name starting with a letter, 48 characters at most, with letters, digits, - and _. Avoid double or trailing underscores. SSHCode reserves the t3-code, t3_code, t3u- and t3u_ prefixes.",
    );
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("Enter valid JSON for the server configuration.");
  }
  if (!isRecord(raw) || "command" in raw === "url" in raw)
    throw new Error("Enter one command or one HTTP URL.");
  const variables = (value: unknown) => {
    if (value === undefined) return [];
    if (!isRecord(value)) throw new Error("Enter env and headers as JSON objects.");
    return Object.entries(value).map(([key, reference]) => ({ name: key, value: reference }));
  };
  const allowed =
    "command" in raw ? ["command", "args", "env", "eager"] : ["url", "headers", "oauth"];
  if (Object.keys(raw).some((key) => !allowed.includes(key)))
    throw new Error("Check the fields for this transport.");
  const oauth = raw.oauth;
  if (
    oauth !== undefined &&
    (!isRecord(oauth) ||
      Object.keys(oauth).some((key) => !["clientId", "clientSecret"].includes(key)))
  )
    throw new Error("OAuth accepts clientId and clientSecret.");
  const transport =
    "command" in raw
      ? {
          type: "stdio",
          command: raw.command,
          args: raw.args ?? [],
          env: variables(raw.env),
          ...("eager" in raw && { eager: raw.eager }),
        }
      : {
          type: "http",
          url: raw.url,
          headers: variables(raw.headers),
          ...(isRecord(oauth) && {
            oauth: {
              clientId: oauth.clientId,
              ...(oauth.clientSecret !== undefined && {
                clientSecret: { value: oauth.clientSecret },
              }),
            },
          }),
        };
  try {
    return decodeConfig({ enabled, transport });
  } catch {
    throw new Error(
      "Check the command or HTTP URL. Use ${ENV_VAR} for credential fields. URLs must omit login details, query strings and fragments.",
    );
  }
}

/**
 * Projects keep their own on or off for a server under its name. This moves those choices to a
 * new name, so a server that is off in a project does not turn on there by being renamed.
 */
export function renamedProjectChoices(
  overrides: Readonly<Record<string, ProjectSettingsOverrides>>,
  from: string,
  to: string,
): Record<string, ProjectSettingsOverrides> {
  return Object.fromEntries(
    Object.entries(overrides).flatMap(([projectId, project]) => {
      const { [from]: choice, ...rest } = project.mcpServers ?? {};
      // An entry with its own transport is the project's own server of that name.
      return choice === undefined || choice.transport !== undefined || Object.hasOwn(rest, to)
        ? []
        : [[projectId, { ...project, mcpServers: { ...rest, [to]: choice } }]];
    }),
  );
}
