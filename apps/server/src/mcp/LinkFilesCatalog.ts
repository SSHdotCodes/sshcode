import { resolveMcpProviderInstance } from "./EagerAgentToolCatalog.ts";

/** Include only harnesses whose SSHCode transport refreshes their running tool catalog. */
export function refreshesLinkFilesCatalog(
  instances: Readonly<Record<string, { readonly driver: string } | undefined>>,
  instanceId: string | undefined,
): boolean {
  if (instanceId === undefined) return false;
  const driver = resolveMcpProviderInstance(instances, instanceId)?.driver ?? instanceId;
  // OpenCode re-lists over the idle HTTP stream. Grok and some registry agents
  // refresh natively, but T3's ACP bridges cannot carry idle notifications.
  return driver === "codex" || driver === "claudeAgent" || driver === "opencode";
}

export interface LinkFilesCatalogSnapshot {
  inFirstList?: boolean;
  inLastList?: boolean;
}
