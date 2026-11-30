/**
 * The agent MCP server's registered tools, as `tools/list` starts from before each caller's
 * rewrite. The MCP layer registers them; Settings > Agents measures its token cost line from
 * them. Empty until the MCP layer is built.
 */
let lookup: () => ReadonlyArray<Record<string, unknown>> = () => [];

export function registerListedAgentTools(next: () => ReadonlyArray<Record<string, unknown>>) {
  lookup = next;
}

export function listedAgentTools(): ReadonlyArray<Record<string, unknown>> {
  return lookup();
}
