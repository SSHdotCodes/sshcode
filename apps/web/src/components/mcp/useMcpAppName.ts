import { useAccountName } from "../../hooks/useAccountName";
import { MCP_APPS, OTHER_MCP_APPS } from "./mcpApps";

const catalog = new Set(
  [...MCP_APPS, ...OTHER_MCP_APPS].filter((app) => app.id !== "other").map((app) => app.name),
);

/** Keep catalog labels, even for apps that aren't model providers. */
export function useMcpAppName() {
  const accountName = useAccountName();
  return (id: string, name: string) => (catalog.has(name) ? name : accountName(id, name));
}
