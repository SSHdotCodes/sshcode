/**
 * Settings > Agents token cost: the harnesses its line names.
 * The line itself is computed by the server from the text it sends (`server.getAgentTokenCost`).
 */
import type { AgentBehaviorLevels } from "@t3tools/contracts";

export type AgentTokenLevel = AgentBehaviorLevels["tokens"];

/** Harnesses the estimates name, as the owner knows them. */
export type AgentTokenHarness =
  | "claudeCode"
  | "codex"
  | "antigravity"
  | "grok"
  | "devin"
  | "opencode"
  | "muse"
  | "pi"
  | "stepCode"
  | "cursor"
  | "mistralVibe"
  | "hermes"
  | "qwenCode";

/** The harness a provider instance runs, as the cost line names it; null for others. */
export function agentTokenHarness(
  driver: string | null | undefined,
  agentId?: string | null,
): AgentTokenHarness | null {
  switch (driver) {
    case "claudeAgent":
      return "claudeCode";
    case "codex":
    case "antigravity":
    case "grok":
    case "opencode":
    case "muse":
    case "pi":
    case "stepCode":
    case "cursor":
      return driver;
    case "qwen":
    case "qwenCode":
      return "qwenCode";
    case "acpRegistry":
      switch (agentId?.trim()) {
        case "devin":
          return "devin";
        case "mistral-vibe":
          return "mistralVibe";
        case "hermes":
          return "hermes";
        case "qwen":
        case "qwen-code":
          return "qwenCode";
        default:
          return null;
      }
    default:
      return null;
  }
}
