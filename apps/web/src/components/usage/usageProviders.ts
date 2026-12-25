import type { UsageProviderKind } from "@t3tools/contracts";

import { ProviderDriverKind } from "@t3tools/contracts";

type UsageProviderPresentation = {
  readonly label: string;
  readonly color: string;
  readonly driverKind: ProviderDriverKind;
  /** The registry agent whose icon stands for a harness that runs through the ACP registry. */
  readonly acpRegistryAgentId?: string;
};

/**
 * Exhaustive presentation for providers supported by the usage contract.
 * Declaration order is reused by every chart and table, so adding a provider
 * only requires its contract support and one entry here.
 */
export const PROVIDER_PRESENTATION: Record<UsageProviderKind, UsageProviderPresentation> = {
  codex: {
    label: "Codex",
    color: "var(--contrast-foreground)",
    driverKind: ProviderDriverKind.make("codex"),
  },
  claude: {
    label: "Claude Code",
    color: "#d97757",
    driverKind: ProviderDriverKind.make("claudeAgent"),
  },
  grok: {
    label: "Grok Build",
    // Contrast-aware neutral between the Codex series and muted chart chrome.
    color: "color-mix(in oklab, var(--contrast-foreground) 72%, var(--background))",
    driverKind: ProviderDriverKind.make("grok"),
  },
  cursor: { label: "Cursor", color: "#8b8b8b", driverKind: ProviderDriverKind.make("cursor") },
  opencode: {
    label: "OpenCode",
    color: "#5b9bbd",
    driverKind: ProviderDriverKind.make("opencode"),
  },
  antigravity: {
    label: "Antigravity",
    color: "#8c7bd1",
    driverKind: ProviderDriverKind.make("antigravity"),
  },
  pi: {
    label: "Pi",
    color: "#4d9f8a",
    driverKind: ProviderDriverKind.make("pi"),
  },
  muse: {
    label: "Muse Code",
    color: "#c768a8",
    driverKind: ProviderDriverKind.make("muse"),
  },
  vibe: {
    label: "Mistral Vibe",
    color: "#e8a33d",
    driverKind: ProviderDriverKind.make("acpRegistry"),
    acpRegistryAgentId: "mistral-vibe",
  },
  "qwen-code": {
    label: "Qwen Code",
    color: "#8b6bd1",
    driverKind: ProviderDriverKind.make("acpRegistry"),
    acpRegistryAgentId: "qwen-code",
  },
  kimi: {
    label: "Kimi Code",
    color: "#4ba3a0",
    driverKind: ProviderDriverKind.make("acpRegistry"),
    acpRegistryAgentId: "kimi",
  },
  hermes: {
    label: "Hermes",
    color: "#c69053",
    driverKind: ProviderDriverKind.make("acpRegistry"),
    acpRegistryAgentId: "hermes",
  },
  devin: {
    label: "Devin",
    color: "#3e7bfa",
    driverKind: ProviderDriverKind.make("acpRegistry"),
    acpRegistryAgentId: "devin",
  },
};

/**
 * Whether the page's filter hides this program. Agents added from the registry share one driver,
 * so each of them goes by its own registry id.
 */
export function isUsageProgramHidden(
  hiddenProviders: ReadonlySet<UsageProviderKind>,
  driver: ProviderDriverKind,
  registryAgentId?: string | null,
): boolean {
  return [...hiddenProviders].some((provider) => {
    const { driverKind, acpRegistryAgentId } = PROVIDER_PRESENTATION[provider];
    return (
      driverKind === driver &&
      (acpRegistryAgentId === undefined || acpRegistryAgentId === registryAgentId)
    );
  });
}

/** Stable provider reading order across charts, summaries, tables, and hover rows. */
export const PROVIDER_ORDER = Object.keys(PROVIDER_PRESENTATION) as UsageProviderKind[];

/** Providers with real activity, independent of the metric currently displayed. */
export function providersWithUsage(
  totals: readonly {
    readonly provider: UsageProviderKind;
    readonly costUsd: number;
    readonly totalTokens: number;
  }[],
): readonly UsageProviderKind[] {
  const active = new Set(
    totals
      .filter((entry) => entry.totalTokens > 0 || entry.costUsd > 0)
      .map((entry) => entry.provider),
  );
  return PROVIDER_ORDER.filter((provider) => active.has(provider));
}
