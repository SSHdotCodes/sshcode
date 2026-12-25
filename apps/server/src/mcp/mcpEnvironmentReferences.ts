import type { McpServerVariable, ResolvedMcpServer } from "@t3tools/contracts";
import type { LeftOutMcpServer } from "@t3tools/provider-core/server/mcpSession";

const REFERENCE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}|\{\{([A-Z_][A-Z0-9_]*)\}\}/g;

const serverValues = ({ transport }: ResolvedMcpServer): ReadonlyArray<string> =>
  transport.type === "stdio"
    ? transport.env.map((v) => v.value)
    : [
        ...transport.headers.map((v) => v.value),
        ...(transport.oauth?.clientSecret ? [transport.oauth.clientSecret.value] : []),
      ];

/** The environment variables the servers name, each once. */
export function environmentReferenceNames(servers: ReadonlyArray<ResolvedMcpServer>) {
  const names = new Set<string>();
  for (const server of servers) {
    for (const value of serverValues(server)) {
      for (const match of value.matchAll(REFERENCE)) names.add(match[1] ?? `key:${match[2]}`);
    }
  }
  return [...names];
}

/**
 * The servers with each reference replaced by its variable's value. A server naming a variable
 * that isn't set, with no default, is left out: it would start without its credential.
 */
export function expandEnvironmentReferences(
  servers: ReadonlyArray<ResolvedMcpServer>,
  lookup: (name: string) => string | undefined,
): {
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  readonly missing: ReadonlyArray<string>;
  readonly leftOut: ReadonlyArray<LeftOutMcpServer>;
} {
  const missing = new Set<string>();
  const leftOut: Array<LeftOutMcpServer> = [];
  const expanded = servers.flatMap((server): ReadonlyArray<ResolvedMcpServer> => {
    const unset = new Set<string>();
    const expand = (value: string) =>
      value.replace(
        REFERENCE,
        (_match, envName: string | undefined, keyName: string | undefined) => {
          const name = envName ?? `key:${keyName}`;
          const variable = lookup(name);
          if (variable === undefined) unset.add(name);
          return variable ?? "";
        },
      );
    const variables = (list: ReadonlyArray<McpServerVariable>) =>
      list.map((variable) => ({ ...variable, value: expand(variable.value) }));
    const transport =
      server.transport.type === "stdio"
        ? {
            ...server.transport,
            env: variables(server.transport.env),
          }
        : {
            ...server.transport,
            headers: variables(server.transport.headers),
            ...(server.transport.oauth === undefined
              ? {}
              : {
                  oauth: {
                    ...server.transport.oauth,
                    ...(server.transport.oauth.clientSecret === undefined
                      ? {}
                      : {
                          clientSecret: {
                            ...server.transport.oauth.clientSecret,
                            value: expand(server.transport.oauth.clientSecret.value),
                          },
                        }),
                  },
                }),
          };
    if (unset.size > 0) {
      for (const name of unset) missing.add(name);
      leftOut.push({
        name: server.name,
        reason: `${[...unset].join(" and ")} ${unset.size === 1 ? "is" : "are"} not set on this computer`,
      });
      return [];
    }
    return [{ ...server, transport }];
  });
  return { servers: expanded, missing: [...missing], leftOut };
}

/** Report a missing name once across all servers and chats during the shell cache period. */
export function missingMcpReferenceWarnings(periodMs: number) {
  const expires = new Map<string, number>();
  return (names: readonly string[], now: number) => {
    for (const [name, until] of expires) if (until <= now) expires.delete(name);
    const fresh: string[] = [];
    for (const name of names) {
      if (expires.has(name)) continue;
      expires.set(name, now + periodMs);
      fresh.push(name);
    }
    return fresh;
  };
}
