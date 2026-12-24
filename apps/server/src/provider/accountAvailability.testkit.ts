import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";

const gemini = ["gemini-4-neon", "gemini-helium"];

export function google(
  id: string,
  displayName: string,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  extra: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make("antigravity"),
    displayName,
    enabled: true,
    installed: true,
    version: "1.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-21T05:00:00.000Z",
    models: [...gemini, "claude-opus-5-5"].map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: { optionDescriptors: [] },
    })),
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt: "2026-12-21T05:00:00.000Z", windows },
    ...extra,
  };
}

export const weekly = (usedPercent: number, extra: Partial<ServerProviderUsageWindow> = {}) => ({
  id: "gemini-weekly",
  label: "Gemini · Weekly",
  kind: "weekly" as const,
  modelIds: gemini,
  usedPercent,
  ...extra,
});
