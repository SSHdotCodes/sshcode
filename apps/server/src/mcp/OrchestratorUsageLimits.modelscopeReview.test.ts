import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { collectUsageLimits } from "./OrchestratorUsageLimits.ts";

// Review reproducer (modelscope-review-1): a balance-only reading reaches agents as an empty
// `windows` list. The `usage_limits` tool drops `balance`, so an agent cannot see magicubes left.
describe("usage_limits with a balance-only ModelScope reading", () => {
  const checkedAt = "2026-11-10T12:00:00.000Z";
  const now = Date.parse(checkedAt);
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("qwen_modelscope"),
    driver: ProviderDriverKind.make("acpRegistry"),
    displayName: "Qwen Code · ModelScope",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      balance: { available: 180, unit: "magicubes", label: "Magicubes" },
    },
  };

  it("reports the remaining balance to agents", () => {
    const row = collectUsageLimits([provider], [], now, {}).providers[0];
    expect(row?.windows).toEqual([]);
    expect(row).toHaveProperty("balance");
    expect(row).not.toHaveProperty("pace");
  });
});
