import type { RuntimeMode } from "@t3tools/contracts";

// Keep the Codex labels in sync with codexRuntimeModeTurnDefaults in
// apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts.
const codexWorkspaceLabel = "Codex sandbox: writes only in this chat's folders, no network.";
const codexEnforcementLabels = {
  "approval-required": "Codex sandbox: commands can read, not write.",
  "auto-accept-edits": codexWorkspaceLabel,
  auto: codexWorkspaceLabel,
  "full-access": "No sandbox.",
} satisfies Record<RuntimeMode, string>;

export function runtimeModeEnforcementLabel(driver: string | undefined, mode: RuntimeMode): string {
  switch (driver) {
    case "codex":
      return codexEnforcementLabels[mode];
    case "cursor":
      return mode === "full-access" ? "No sandbox." : "Cursor's shell sandbox is on.";
    case "muse":
      return mode === "full-access" ? "No sandbox." : "Muse's shell sandbox is on.";
    case undefined:
      return "Sandbox depends on the agent.";
    default:
      return mode === "full-access"
        ? "SSHCode adds no OS sandbox."
        : "Approvals only; SSHCode adds no OS sandbox.";
  }
}
