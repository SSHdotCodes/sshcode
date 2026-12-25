/**
 * Settings > Agents: the five sliders both clients draw, their copy, and how a level is
 * written. Levels live in each server's settings. The Mac writes its own server; the phone
 * writes every server it can and shows the most recent choice.
 */
import {
  agentBehaviorLevels,
  DEFAULT_AGENT_BEHAVIOR,
  type AgentBehaviorLevels,
  type AgentTokenCost,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import {
  agentTokenHarness,
  type AgentTokenHarness,
  type AgentTokenLevel,
} from "@t3tools/shared/agentTokenEstimates";

import { supportsSharedSettingsSync } from "./sharedSettings.ts";

export type AgentBehaviorKey = keyof AgentBehaviorLevels;

interface SliderOf<K extends AgentBehaviorKey> {
  readonly key: K;
  readonly title: string;
  readonly levels: ReadonlyArray<{
    readonly level: AgentBehaviorLevels[K];
    readonly label: string;
    readonly copy: string;
    /** A short cost hint where the cost is real; only Token use shows numbers. */
    readonly hint?: string;
  }>;
}

export type AgentBehaviorSlider = { [K in AgentBehaviorKey]: SliderOf<K> }[AgentBehaviorKey];
export type AgentBehaviorLevelOption = AgentBehaviorSlider["levels"][number];

export const AGENT_BEHAVIOR_TITLE = "Agents";
export const AGENT_BEHAVIOR_NOTE =
  "How agents work in every chat. Changes apply to new turns and sync to all your devices.";
export const AGENT_BEHAVIOR_RESET_LABEL = "Reset all to Default";
export const HEAVY_COMMANDS_TITLE = "Heavy commands at once";
export const HEAVY_COMMANDS_NOTE = "Typechecks and test suites from all agents share these slots.";
/** Shown on a chat's Subagents switch while the Subagents level is None. */
export const SUBAGENTS_OFF_IN_SETTINGS = "Off in Settings › Agents";

const USES_MORE = "Uses more usage";

export const AGENT_BEHAVIOR_SLIDERS: ReadonlyArray<AgentBehaviorSlider> = [
  {
    key: "tokens",
    title: "Token use",
    levels: [
      {
        level: "low",
        label: "Low",
        copy: "Closest to the native app. SSHCode's extra tools load only when an agent needs them, and its instructions are trimmed. Chats, subagents, cards, the phone and limits all still work.",
      },
      {
        level: "default",
        label: "Default",
        copy: "SSHCode's full tools and instructions in every chat.",
      },
      {
        level: "high",
        label: "High",
        copy: "Live progress: each working agent shows its stages, time left and short updates. Agents spend a little more to report them.",
      },
    ],
  },
  {
    key: "subagents",
    title: "Subagents",
    levels: [
      {
        level: "none",
        label: "None",
        copy: "Agents do all the work themselves: no subagents of any kind and no councils.",
      },
      {
        level: "low",
        label: "Low",
        copy: "Only when you ask, when an agent lacks a needed capability, or when its quota runs out.",
      },
      {
        level: "default",
        label: "Default",
        copy: "Agents decide: they hand off work when that clearly beats doing it themselves.",
      },
      {
        level: "high",
        label: "High",
        copy: "Agents split more work across other models and get more second opinions, for the best result. Uses more of your other plans.",
        hint: USES_MORE,
      },
    ],
  },
  {
    key: "questions",
    title: "Questions",
    levels: [
      {
        level: "fewer",
        label: "Fewer",
        copy: "Agents decide on their own and ask only before spending money, deleting work or changing direction.",
      },
      {
        level: "default",
        label: "Default",
        copy: "Agents ask when your request leaves a real choice open, and otherwise decide and tell you.",
      },
      {
        level: "more",
        label: "More",
        copy: "Agents check with you before big or ambiguous choices.",
      },
    ],
  },
  {
    key: "verification",
    title: "Checking work",
    levels: [
      {
        level: "light",
        label: "Light",
        copy: "Quick checks: typecheck and the tests that changed.",
      },
      {
        level: "default",
        label: "Default",
        copy: "Agents run the checks that fit the change and look at the real result when it matters.",
      },
      {
        level: "thorough",
        label: "Thorough",
        copy: "Full test runs, a look at the real screen or output, and a second model's review before big work is called done. Takes longer.",
        hint: USES_MORE,
      },
    ],
  },
  {
    key: "replies",
    title: "Replies",
    levels: [
      {
        level: "short",
        label: "Short",
        copy: "A few lines: what changed and anything you need to do.",
      },
      {
        level: "default",
        label: "Default",
        copy: "Agents pick the length that fits the question.",
      },
      {
        level: "detailed",
        label: "Detailed",
        copy: "Fuller explanations with the reasoning and evidence.",
      },
    ],
  },
];

/** Where a slider sits: its stops, the current one, and Default's, for the marker above it. */
export function agentBehaviorSliderState(slider: AgentBehaviorSlider, levels: AgentBehaviorLevels) {
  const current = levels[slider.key];
  const options: ReadonlyArray<AgentBehaviorLevelOption> = slider.levels;
  const index = Math.max(
    0,
    options.findIndex((option) => option.level === current),
  );
  return {
    options,
    index,
    option: options[index]!,
    defaultIndex: options.findIndex((option) => option.level === "default"),
  };
}

const SUMMARY_LABELS: { readonly [K in AgentBehaviorKey]: (label: string) => string } = {
  tokens: (label) => `${label} tokens`,
  subagents: (label) => (label === "None" ? "No subagents" : `Subagents ${label.toLowerCase()}`),
  questions: (label) => `${label} questions`,
  verification: (label) => `${label} checks`,
  replies: (label) => `${label} replies`,
};

/** The Settings row's subtitle: the levels that differ from Default, or "Default". */
export function agentBehaviorSummary(levels: AgentBehaviorLevels): string {
  const changed = AGENT_BEHAVIOR_SLIDERS.flatMap((slider) => {
    const { option } = agentBehaviorSliderState(slider, levels);
    return option.level === "default" ? [] : [SUMMARY_LABELS[slider.key](option.label)];
  });
  return changed.length === 0 ? "Default" : changed.join(" · ");
}

/** One level for one server: patches deep-merge, so the other levels keep their stored value. */
export function agentBehaviorPatch<K extends AgentBehaviorKey>(
  key: K,
  level: AgentBehaviorLevels[K],
): ServerSettingsPatch {
  return { agentBehavior: { [key]: level } };
}

/** The levels with one changed. */
export function withAgentBehaviorLevel<K extends AgentBehaviorKey>(
  levels: AgentBehaviorLevels,
  key: K,
  level: AgentBehaviorLevels[K],
): AgentBehaviorLevels {
  return { ...levels, [key]: level };
}

/**
 * The phone's write to every server: all five levels as it shows them, so servers that had
 * drifted apart agree again after any change made on the phone.
 */
export function agentBehaviorLevelsPatch(levels: AgentBehaviorLevels): ServerSettingsPatch {
  return { agentBehavior: { ...levels } };
}

export function agentBehaviorSyncPatch<K extends AgentBehaviorKey>(
  shown: AgentBehaviorLevels,
  key: K,
  level: AgentBehaviorLevels[K],
): ServerSettingsPatch {
  return agentBehaviorLevelsPatch(withAgentBehaviorLevel(shown, key, level));
}

export const AGENT_BEHAVIOR_RESET_PATCH = agentBehaviorLevelsPatch(DEFAULT_AGENT_BEHAVIOR);

/** The most recent choice across servers; null before any server's settings load. */
export function syncedAgentBehavior(
  configs: ReadonlyMap<
    string,
    { readonly settings: Pick<ServerSettings, "agentBehavior" | "agentBehaviorChangedAt"> }
  >,
): AgentBehaviorLevels | null {
  let latest: Pick<ServerSettings, "agentBehavior"> | null = null;
  let latestAt = -1;
  for (const { settings } of configs.values()) {
    const changedAt = settings.agentBehaviorChangedAt ?? 0;
    if (changedAt > latestAt) {
      latest = settings;
      latestAt = changedAt;
    }
  }
  return latest === null ? null : agentBehaviorLevels(latest.agentBehavior);
}

/**
 * What the phone shows and writes to: the connected machines that sync settings, and the most
 * recent choice among them. An offline machine's newer choice is in force nowhere the phone can
 * reach, so it never shows.
 */
export function agentBehaviorOnMachines<
  T extends Parameters<typeof supportsSharedSettingsSync>[0] & {
    readonly environmentId: string;
    readonly serverConfig: {
      readonly settings: Pick<ServerSettings, "agentBehavior" | "agentBehaviorChangedAt">;
    } | null;
  },
>(environments: ReadonlyArray<T>): { readonly targets: T[]; readonly levels: AgentBehaviorLevels } {
  const targets = environments.filter(supportsSharedSettingsSync);
  const configs = new Map(
    targets.flatMap((target) =>
      target.serverConfig === null ? [] : [[target.environmentId, target.serverConfig] as const],
    ),
  );
  return { targets, levels: syncedAgentBehavior(configs) ?? DEFAULT_AGENT_BEHAVIOR };
}

/** True while this server's Subagents level is None, which turns every chat's switch off. */
export function subagentsOffInSettings(
  settings: Pick<ServerSettings, "agentBehavior"> | null | undefined,
): boolean {
  return agentBehaviorLevels(settings?.agentBehavior).subagents === "none";
}

export { agentTokenHarness };

export const AGENT_TOKEN_HARNESS_LABELS: { readonly [H in AgentTokenHarness]: string } = {
  claudeCode: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  grok: "Grok",
  devin: "Devin",
  opencode: "OpenCode",
  muse: "Muse",
  pi: "Pi",
  stepCode: "Step Code",
  cursor: "Cursor",
  mistralVibe: "Mistral Vibe",
  hermes: "Hermes",
  qwenCode: "Qwen Code",
};

const HARNESS_ORDER = Object.keys(AGENT_TOKEN_HARNESS_LABELS) as ReadonlyArray<AgentTokenHarness>;

const groupThousands = (value: number) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** Tokens as bytes / 4, rounded to two significant digits: 6,537 bytes -> "1,600". */
export function aboutTokens(bytes: number): string {
  const tokens = bytes / 4;
  if (!(tokens >= 1)) return "0";
  const step = 10 ** Math.max(0, Math.floor(Math.log10(tokens)) - 1);
  return groupThousands(Math.round(tokens / step) * step);
}

/** One decimal under 10%, none above: 0.0128 -> "1.3%", 0.214 -> "21%". */
export function shareText(share: number): string {
  const tenths = Math.round(share * 1000) / 10;
  return tenths < 10 ? `${tenths.toFixed(1)}%` : `${Math.round(share * 100)}%`;
}

export const AGENT_TOKEN_COST_DEFERRED_NOTE = "Tool details load when an agent looks them up.";

export interface AgentTokenCostRow {
  readonly harness: AgentTokenHarness;
  /** "Claude Code · about 1,600 tokens · 0.8%"; no percent without request sizes. */
  readonly text: string;
}

export interface AgentTokenCostView {
  readonly line: string;
  /** One row per harness used in the last 7 days, for the hover (Mac) or tap (phone) detail. */
  readonly rows: ReadonlyArray<AgentTokenCostRow>;
  /** Shown once under the rows when a listed harness loads tool details on lookup. */
  readonly footer: string | null;
}

/**
 * Token use's cost line at one level, from the server's measured fixed text and this user's
 * last 7 days: weighted by turns per harness (every harness alike before there are any).
 * Harnesses the server could not measure never appear. Null with nothing measured.
 */
export function agentTokenCostLine(
  level: AgentTokenLevel,
  report: AgentTokenCost | null | undefined,
): AgentTokenCostView | null {
  const harnesses = HARNESS_ORDER.flatMap((harness) => {
    const entry = report?.harnesses.find((candidate) => candidate.harness === harness);
    return entry === undefined ? [] : [{ ...entry, harness }];
  });
  const anyTurns = harnesses.some((entry) => entry.turns > 0);
  const weighted = harnesses.flatMap((entry) => {
    const weight = anyTurns ? entry.turns : 1;
    return weight > 0 ? [{ entry, weight, bytes: entry[level].fixedTextBytes }] : [];
  });
  if (weighted.length === 0) return null;
  const totalWeight = weighted.reduce((sum, item) => sum + item.weight, 0);
  const fixedBytes =
    weighted.reduce((sum, item) => sum + item.weight * item.bytes, 0) / totalWeight;
  const share = (item: (typeof weighted)[number]) =>
    item.entry.typicalRequestTokens === undefined || item.entry.typicalRequestTokens <= 0
      ? null
      : item.bytes / 4 / item.entry.typicalRequestTokens;
  const sized = weighted.flatMap((item) => {
    const value = share(item);
    return value === null ? [] : [{ weight: item.weight, value }];
  });
  const sizedWeight = sized.reduce((sum, item) => sum + item.weight, 0);
  const typicalShare =
    sizedWeight > 0
      ? sized.reduce((sum, item) => sum + item.weight * item.value, 0) / sizedWeight
      : null;
  const tokens = `Adds about ${aboutTokens(fixedBytes)} tokens to each request`;
  const line =
    typicalShare === null
      ? `${tokens}.`
      : `${tokens}: about ${shareText(typicalShare)} of a typical one in your chats.`;
  const used = weighted.filter((item) => item.entry.turns > 0);
  const rows = used.map((item): AgentTokenCostRow => {
    const value = share(item);
    return {
      harness: item.entry.harness,
      text: `${AGENT_TOKEN_HARNESS_LABELS[item.entry.harness]} · about ${aboutTokens(item.bytes)} tokens${value === null ? "" : ` · ${shareText(value)}`}${item.entry.detail === undefined ? "" : ` · ${item.entry.detail}`}`,
    };
  });
  const footer = used.some((item) => item.entry[level].toolsLoadOnLookup)
    ? AGENT_TOKEN_COST_DEFERRED_NOTE
    : null;
  return { line, rows, footer };
}
