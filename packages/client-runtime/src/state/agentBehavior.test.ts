import {
  AGENT_QUESTION_LEVELS,
  AGENT_REPLY_LEVELS,
  AGENT_SUBAGENT_LEVELS,
  AGENT_TOKEN_LEVELS,
  AGENT_VERIFICATION_LEVELS,
  DEFAULT_AGENT_BEHAVIOR,
  ServerSettingsPatch,
  type AgentBehaviorLevels,
  type AgentTokenCost,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  AGENT_BEHAVIOR_RESET_PATCH,
  AGENT_BEHAVIOR_SLIDERS,
  agentBehaviorOnMachines,
  agentBehaviorPatch,
  agentBehaviorSliderState,
  agentBehaviorSummary,
  agentBehaviorSyncPatch,
  aboutTokens,
  agentTokenCostLine,
  agentTokenHarness,
  shareText,
  subagentsOffInSettings,
  syncedAgentBehavior,
} from "./agentBehavior.ts";

const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("Settings > Agents sliders", () => {
  it("draws every contract level once, in order, with Default where today's behavior is", () => {
    expect(AGENT_BEHAVIOR_SLIDERS.map((slider) => slider.title)).toEqual([
      "Token use",
      "Subagents",
      "Questions",
      "Checking work",
      "Replies",
    ]);
    const contract = {
      tokens: AGENT_TOKEN_LEVELS,
      subagents: AGENT_SUBAGENT_LEVELS,
      questions: AGENT_QUESTION_LEVELS,
      verification: AGENT_VERIFICATION_LEVELS,
      replies: AGENT_REPLY_LEVELS,
    };
    for (const slider of AGENT_BEHAVIOR_SLIDERS) {
      expect(slider.levels.map((option) => option.level)).toEqual(contract[slider.key]);
      const state = agentBehaviorSliderState(slider, DEFAULT_AGENT_BEHAVIOR);
      expect(state.index).toBe(state.defaultIndex);
      expect(state.option.label).toBe("Default");
    }
  });

  it("maps a stored level to its stop, and anything unknown to Default", () => {
    const subagents = AGENT_BEHAVIOR_SLIDERS[1]!;
    expect(
      agentBehaviorSliderState(subagents, { ...DEFAULT_AGENT_BEHAVIOR, subagents: "none" }),
    ).toMatchObject({ index: 0, defaultIndex: 2, option: { label: "None" } });
    expect(
      agentBehaviorSliderState(subagents, { ...DEFAULT_AGENT_BEHAVIOR, subagents: "high" }),
    ).toMatchObject({ index: 3, option: { label: "High", hint: "Uses more usage" } });
    // A level written by a newer client reads as Default here, through the contract helper.
    expect(
      syncedAgentBehavior(
        new Map([
          [
            "mac",
            { settings: { agentBehavior: { ...DEFAULT_AGENT_BEHAVIOR, subagents: "most" } } },
          ],
        ]),
      ),
    ).toEqual(DEFAULT_AGENT_BEHAVIOR);
  });

  it("summarizes the levels that differ from Default for the Settings row", () => {
    expect(agentBehaviorSummary(DEFAULT_AGENT_BEHAVIOR)).toBe("Default");
    expect(
      agentBehaviorSummary({ ...DEFAULT_AGENT_BEHAVIOR, tokens: "high", subagents: "low" }),
    ).toBe("High tokens · Subagents low");
    expect(
      agentBehaviorSummary({
        tokens: "low",
        subagents: "none",
        questions: "fewer",
        verification: "thorough",
        replies: "short",
      }),
    ).toBe("Low tokens · No subagents · Fewer questions · Thorough checks · Short replies");
  });

  it("writes one level on the Mac, all five from the phone, and the full default on reset", () => {
    expect(decodePatch(agentBehaviorPatch("tokens", "high"))).toEqual({
      agentBehavior: { tokens: "high" },
    });
    const shown = { ...DEFAULT_AGENT_BEHAVIOR, tokens: "high" as const };
    expect(decodePatch(agentBehaviorSyncPatch(shown, "replies", "short"))).toEqual({
      agentBehavior: { ...DEFAULT_AGENT_BEHAVIOR, tokens: "high", replies: "short" },
    });
    expect(decodePatch(AGENT_BEHAVIOR_RESET_PATCH)).toEqual({
      agentBehavior: {
        tokens: "default",
        subagents: "default",
        questions: "default",
        verification: "default",
        replies: "default",
      },
    });
  });

  it("shows the most recent choice when servers disagree", () => {
    const mac = {
      settings: {
        agentBehavior: { ...DEFAULT_AGENT_BEHAVIOR, tokens: "high" },
        agentBehaviorChangedAt: 20,
      },
    };
    const stale = {
      settings: {
        agentBehavior: { ...DEFAULT_AGENT_BEHAVIOR, replies: "short" },
        agentBehaviorChangedAt: 10,
      },
    };
    const untouched = { settings: { agentBehavior: DEFAULT_AGENT_BEHAVIOR } };
    expect(syncedAgentBehavior(new Map())).toBeNull();
    expect(syncedAgentBehavior(new Map([["other", untouched]]))).toEqual(DEFAULT_AGENT_BEHAVIOR);
    type Config =
      Parameters<typeof syncedAgentBehavior>[0] extends ReadonlyMap<string, infer V> ? V : never;
    const orders: ReadonlyArray<ReadonlyArray<readonly [string, Config]>> = [
      [
        ["stale", stale],
        ["mac", mac],
        ["other", untouched],
      ],
      [
        ["other", untouched],
        ["mac", mac],
        ["stale", stale],
      ],
    ];
    for (const order of orders) {
      expect(syncedAgentBehavior(new Map(order))).toEqual({
        ...DEFAULT_AGENT_BEHAVIOR,
        tokens: "high",
      });
    }
  });

  it("shows the phone the choice on machines it can write to, never an offline machine's", () => {
    const machine = (
      environmentId: string,
      phase: "connected" | "offline",
      subagents: AgentBehaviorLevels["subagents"],
      agentBehaviorChangedAt: number,
      threadAutoSettlement = true,
    ) => ({
      environmentId,
      connection: { phase },
      serverConfig: {
        environment: { capabilities: { threadAutoSettlement } },
        settings: {
          agentBehavior: { ...DEFAULT_AGENT_BEHAVIOR, subagents },
          agentBehaviorChangedAt,
        },
      },
    });
    const laptop = machine("laptop", "connected", "low", 10);
    const offline = machine("offline", "offline", "none", 20);
    const oldServer = machine("old", "connected", "high", 30, false);

    const { targets, levels } = agentBehaviorOnMachines([offline, laptop, oldServer]);
    expect(targets).toEqual([laptop]);
    expect(levels.subagents).toBe("low");
    expect(agentBehaviorOnMachines([offline]).levels).toEqual(DEFAULT_AGENT_BEHAVIOR);
  });

  it("turns every chat's Subagents switch off only at None", () => {
    expect(subagentsOffInSettings(null)).toBe(false);
    for (const level of AGENT_SUBAGENT_LEVELS) {
      expect(
        subagentsOffInSettings({ agentBehavior: { ...DEFAULT_AGENT_BEHAVIOR, subagents: level } }),
      ).toBe(level === "none");
    }
  });
});

const level = (fixedTextBytes: number, toolsLoadOnLookup = true) => ({
  fixedTextBytes,
  toolsLoadOnLookup,
});

const report = (harnesses: AgentTokenCost["harnesses"]): AgentTokenCost => ({
  readAt: "2026-11-28T12:00:00.000Z",
  harnesses,
});

describe("Token use cost line", () => {
  it("rounds tokens to two significant digits and percents to one decimal under 10%", () => {
    expect(aboutTokens(6_537)).toBe("1,600");
    expect(aboutTokens(3_250)).toBe("810");
    expect(aboutTokens(57_754)).toBe("14,000");
    expect(aboutTokens(20)).toBe("5");
    expect(shareText(0.0128)).toBe("1.3%");
    expect(shareText(0.0996)).toBe("10%");
    expect(shareText(0.214)).toBe("21%");
  });

  it("weights harnesses by this week's turns and names the share of a typical request", () => {
    const harnesses = report([
      {
        harness: "claudeCode",
        low: level(1_000),
        default: level(6_400),
        high: level(6_800),
        turns: 3,
        typicalRequestTokens: 200_000,
      },
      {
        harness: "antigravity",
        low: level(4_000),
        default: level(40_000, false),
        high: level(44_000, false),
        turns: 1,
        typicalRequestTokens: 100_000,
      },
    ]);
    const view = agentTokenCostLine("default", harnesses);
    // (3 × 1,600 + 10,000) / 4 = 3,700 tokens; (3 × 0.8% + 10%) / 4 = 3.1%.
    expect(view?.line).toBe(
      "Adds about 3,700 tokens to each request: about 3.1% of a typical one in your chats.",
    );
    expect(view?.rows.map((row) => row.text)).toEqual([
      "Claude Code · about 1,600 tokens · 0.8%",
      "Antigravity · about 10,000 tokens · 10%",
    ]);
    expect(view?.footer).toBe("Tool details load when an agent looks them up.");
    // The number follows the slider: (3 × 250 + 1,000) / 4 = 440 tokens.
    expect(agentTokenCostLine("low", harnesses)?.line).toMatch(/^Adds about 440 tokens/);
  });

  it("drops the percent without request sizes, and the footer when no shown harness defers", () => {
    const view = agentTokenCostLine(
      "high",
      report([
        {
          harness: "antigravity",
          low: level(4_000),
          default: level(40_000, false),
          high: level(44_000, false),
          turns: 5,
        },
      ]),
    );
    expect(view).toEqual({
      line: "Adds about 11,000 tokens to each request.",
      rows: [{ harness: "antigravity", text: "Antigravity · about 11,000 tokens" }],
      footer: null,
    });
  });

  it("without history weighs every measured harness alike and lists none", () => {
    const view = agentTokenCostLine(
      "low",
      report([
        { harness: "claudeCode", low: level(1_000), default: level(1), high: level(1), turns: 0 },
        { harness: "codex", low: level(3_000), default: level(1), high: level(1), turns: 0 },
      ]),
    );
    expect(view).toEqual({
      line: "Adds about 500 tokens to each request.",
      rows: [],
      footer: null,
    });
  });

  it("leaves out harnesses it does not know and shows nothing with none measured", () => {
    const unknown = {
      harness: "unknownFutureHarness",
      low: level(9_000),
      default: level(9_000),
      high: level(9_000),
      turns: 50,
      typicalRequestTokens: 10_000,
    };
    expect(agentTokenCostLine("default", report([unknown]))).toBeNull();
    expect(agentTokenCostLine("default", undefined)).toBeNull();
    const view = agentTokenCostLine(
      "default",
      report([
        unknown,
        {
          harness: "codex",
          low: level(1),
          default: level(10_000),
          high: level(1),
          turns: 2,
          typicalRequestTokens: 250_000,
        },
      ]),
    );
    expect(view?.line).toBe(
      "Adds about 2,500 tokens to each request: about 1.0% of a typical one in your chats.",
    );
    expect(view?.rows).toHaveLength(1);
  });

  it("names supported registry agents and maps the measured direct drivers", () => {
    expect(agentTokenHarness("acpRegistry", "devin")).toBe("devin");
    expect(agentTokenHarness("acpRegistry", "mistral-vibe")).toBe("mistralVibe");
    expect(agentTokenHarness("acpRegistry", "hermes")).toBe("hermes");
    expect(agentTokenHarness("acpRegistry", "qwen-code")).toBe("qwenCode");
    expect(agentTokenHarness("acpRegistry", "qwen")).toBe("qwenCode");
    expect(agentTokenHarness("qwenCode")).toBe("qwenCode");
    expect(agentTokenHarness("acpRegistry", "kimi")).toBeNull();
    expect(agentTokenHarness("antigravity")).toBe("antigravity");
    expect(agentTokenHarness("opencode")).toBe("opencode");
    expect(agentTokenHarness("muse")).toBe("muse");
    expect(agentTokenHarness("pi")).toBe("pi");
    expect(agentTokenHarness("stepCode")).toBe("stepCode");
    expect(agentTokenHarness("cursor")).toBe("cursor");
    expect(agentTokenHarness(undefined)).toBeNull();
  });

  it("renders labels for Mistral Vibe, Hermes, and Qwen Code rows", () => {
    const view = agentTokenCostLine(
      "default",
      report(
        (["mistralVibe", "hermes", "qwenCode"] as const).map((harness) => ({
          harness,
          low: level(1),
          default: level(4_000, harness === "mistralVibe"),
          high: level(1),
          turns: 1,
        })),
      ),
    );
    expect(view?.rows.map((row) => row.text)).toEqual([
      "Mistral Vibe · about 1,000 tokens",
      "Hermes · about 1,000 tokens",
      "Qwen Code · about 1,000 tokens",
    ]);
  });

  it("includes a harness measurement detail in its breakdown row", () => {
    const view = agentTokenCostLine(
      "default",
      report([
        {
          harness: "cursor",
          low: level(1),
          default: level(4_000, false),
          high: level(1),
          turns: 1,
          detail: "what SSHCode sends; Cursor adds its own",
        },
      ]),
    );
    expect(view?.rows).toEqual([
      {
        harness: "cursor",
        text: "Cursor · about 1,000 tokens · what SSHCode sends; Cursor adds its own",
      },
    ]);
  });

  it("shows Step Code separately from Pi in the breakdown", () => {
    const view = agentTokenCostLine(
      "default",
      report(
        ["pi", "stepCode"].map((harness) => ({
          harness,
          low: level(1),
          default: level(4_000),
          high: level(1),
          turns: 1,
        })),
      ),
    );
    expect(view?.rows.map((row) => row.text)).toEqual([
      "Pi · about 1,000 tokens",
      "Step Code · about 1,000 tokens",
    ]);
  });
});
