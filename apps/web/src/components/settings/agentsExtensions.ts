/**
 * Discovery seam for optional agent extensions: a Settings > Agents row, a quiet
 * Overview row, and a subagent card's menu.
 *
 * Uses Vite's `import.meta.glob` so optional modules under `./private/*.tsx` are
 * bundled when present and resolve to an empty list when absent. Each component owns
 * its own dialogs and renders nothing when it has nothing to show.
 */
import type { EnvironmentId } from "@t3tools/contracts";
import type { ComponentType } from "react";

interface OnEnvironment {
  readonly environmentId: EnvironmentId;
}

export interface AgentsSettingsExtension {
  readonly id: string;
  readonly SettingsRow: ComponentType<OnEnvironment>;
  readonly OverviewRow?: ComponentType<OnEnvironment>;
  /** Beside an app-owned subagent's card in a chat. */
  readonly SubagentCardMenu?: ComponentType<OnEnvironment & { readonly taskId: string }>;
}

interface AgentsSettingsExtensionModule {
  readonly extension?: AgentsSettingsExtension;
}

// A test beside them must not reach the app.
const modules = import.meta.glob<AgentsSettingsExtensionModule>(
  ["./private/*.tsx", "!./private/*.test.tsx"],
  { eager: true },
);

export const AGENTS_SETTINGS_EXTENSIONS: ReadonlyArray<AgentsSettingsExtension> = Object.values(
  modules,
)
  .flatMap((mod) => (mod.extension ? [mod.extension] : []))
  .toSorted((a, b) => a.id.localeCompare(b.id));
