/**
 * Settings > Agents token cost: the harnesses its line names, and older A/B research data.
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

export interface AgentTokenEstimate {
  /** Extra tokens (input + cache reads + output) vs the native harness, in percent. */
  readonly tokensPct: number;
  /** Extra plan usage, weighting tokens the way plans bill them, in percent. */
  readonly usagePct: number;
  /** Date and sample size of the paired task runs behind the percentages. */
  readonly measuredAt: string;
  readonly runs: number;
  /** Fixed context size used for the drift check, measured independently of task usage. */
  readonly budgetBytes: number;
}

/**
 * Research data only: Settings no longer reads this table. Six short tasks per cell were too
 * noisy, and short tasks overstate SSHCode's share of a real chat's requests.
 * Measured on subscription plans across three 5–15 min multi-stage coding tasks
 * (ledger-engine, task-scheduler, query-engine; n=6 balanced runs/arm per harness:
 * Claude Code claude-sonnet-5-5, Codex gpt-6.2-sol medium, Antigravity Neon),
 * compared against each harness running alone without SSHCode instructions or MCP tools.
 * Real-chat cross-check (read-only statev2.sqlite, last 30d long chats >=5m or >=3 turns):
 * SSHCode's added bytes are a smaller static share of long multi-turn request sizes —
 * Claude median 292K tok (0.6% prompt / 5.1% full budget), Codex 186K tok (1.4% prompt+disc /
 * 8.6% full), Antigravity 338K tok (3.1% full; ~5.2% at measured +17.7K prefix), with 97–99%
 * cache re-reads — so single-prompt task means reflect both smaller early-turn context and
 * run-to-run trajectory variance (SE ~3–14pp).
 * Plan usage weights: input 1.0, cache write 1.25, cache read 0.10, output 5.0.
 * Unmeasured harnesses (grok, devin, opencode) are omitted rather than guessed.
 */
export const AGENT_TOKEN_ESTIMATES: Partial<
  Record<AgentTokenLevel, Partial<Record<AgentTokenHarness, AgentTokenEstimate>>>
> = {
  low: {
    // Claude and Codex fixed bytes remeasured 2026-12-20 after the SSHCode naming change.
    claudeCode: {
      tokensPct: -3,
      usagePct: -1,
      measuredAt: "2026-11-27",
      runs: 6,
      budgetBytes: 4012,
    },
    codex: { tokensPct: -17, usagePct: -8, measuredAt: "2026-11-27", runs: 6, budgetBytes: 4012 },
    antigravity: {
      tokensPct: 8,
      usagePct: 7,
      measuredAt: "2026-11-27",
      runs: 6,
      budgetBytes: 4685,
    },
  },
  default: {
    claudeCode: {
      tokensPct: 21,
      usagePct: 11,
      measuredAt: "2026-11-27",
      runs: 6,
      budgetBytes: 57782,
    },
    codex: { tokensPct: 21, usagePct: 13, measuredAt: "2026-11-27", runs: 6, budgetBytes: 60656 },
    // Re-measured after the 12-19 trims on scripts/agent-quality (9 paired tasks, Neon).
    antigravity: {
      tokensPct: 1,
      usagePct: 7,
      measuredAt: "2026-12-19",
      runs: 9,
      budgetBytes: 37876,
    },
  },
  high: {
    claudeCode: {
      tokensPct: 17,
      usagePct: 14,
      measuredAt: "2026-11-27",
      runs: 6,
      budgetBytes: 57978,
    },
    codex: { tokensPct: 6, usagePct: 0, measuredAt: "2026-11-27", runs: 6, budgetBytes: 60852 },
    // Re-measured after the 12-19 trims on scripts/agent-quality (9 paired tasks, Neon).
    antigravity: {
      tokensPct: 2,
      usagePct: 3,
      measuredAt: "2026-12-19",
      runs: 9,
      budgetBytes: 40358,
    },
  },
};

export function agentTokenEstimate(
  level: AgentTokenLevel,
  harness: AgentTokenHarness,
): AgentTokenEstimate | null {
  return AGENT_TOKEN_ESTIMATES[level]?.[harness] ?? null;
}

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
